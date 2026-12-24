/**
 * Runs the real SdkHederaClient against the real contract bytecode, without Hedera.
 *
 * Only the network is replaced: transactions the SDK built, froze and signed are checked for
 * the signature they need, then their call data is executed in Hardhat's EVM as the paying
 * account. Wrong argument order, types, decoding or missing signatures fail here.
 * Not covered: gas prices, HTS's own precompile, node behaviour.
 */
const { ethers, network } = require('hardhat');
const { time } = require('@nomicfoundation/hardhat-network-helpers');

const ESCROW_ID = '0.0.5000';
const TOKEN_ID = '0.0.5001';
const TOPIC_ID = '0.0.5002';
const ARBITER_ID = '0.0.900';
const evm = (id) => ethers.getAddress(ethers.toBeHex(BigInt(id.split('.')[2]), 20));

async function hederaOnEvm() {
  const sdk = await import('@hiero-ledger/sdk');
  const token = await ethers.deployContract('MockToken');
  const contract = await ethers.deployContract('AgentEscrow', [await token.getAddress(), evm(ARBITER_ID)]);
  const contractAddress = await contract.getAddress();
  const publicKeys = new Map();
  const topic = [];
  let nextAccount = 1000;

  const signedBy = (tx, id) => {
    if (!publicKeys.get(id)?.verifyTransaction(tx)) throw new Error(`INVALID_SIGNATURE: ${tx.constructor.name} lacks the signature of ${id}`);
  };
  const as = async (id) => {
    await network.provider.send('hardhat_impersonateAccount', [evm(id)]);
    await network.provider.send('hardhat_setBalance', [evm(id), '0x56BC75E2D63100000']);
    return ethers.getSigner(evm(id));
  };
  const response = (receipt = {}, tx) => ({ transactionId: tx?.transactionId ?? '0.0.1@1.1', getReceipt: async () => receipt });

  const patched = [];
  const patch = (cls, method, fn) => {
    patched.push([cls.prototype, method, Object.getOwnPropertyDescriptor(cls.prototype, method)]);
    cls.prototype[method] = fn;
  };
  patch(sdk.AccountCreateTransaction, 'execute', async function () {
    const id = `0.0.${nextAccount++}`;
    publicKeys.set(id, this.key);
    return response({ accountId: sdk.AccountId.fromString(id) }, this);
  });
  patch(sdk.TransferTransaction, 'execute', async function () {
    for (const [account, amount] of this.tokenTransfers.get(TOKEN_ID)) {
      if (amount.toNumber() > 0) await token.mint(evm(account.toString()), amount.toNumber());
    }
    return response({}, this);
  });
  patch(sdk.AccountAllowanceApproveTransaction, 'execute', async function () {
    const [a] = this.tokenApprovals;
    signedBy(this, a.ownerAccountId.toString());
    if (a.spenderAccountId.toString() !== ESCROW_ID || a.tokenId.toString() !== TOKEN_ID) throw new Error('unexpected allowance');
    await token.connect(await as(a.ownerAccountId.toString())).approve(contractAddress, a.amount.toNumber());
    return response({}, this);
  });
  patch(sdk.ContractExecuteTransaction, 'execute', async function () {
    const payer = this.transactionId.accountId.toString();
    signedBy(this, payer);
    if (this.contractId.toString() !== ESCROW_ID) throw new Error(`unknown contract ${this.contractId}`);
    const sent = await (await as(payer)).sendTransaction({ to: contractAddress, data: ethers.hexlify(this.functionParameters), gasLimit: this.gas.toNumber() });
    await sent.wait();
    return response({}, this);
  });
  patch(sdk.ContractCallQuery, 'execute', async function () {
    const data = await ethers.provider.call({ to: contractAddress, data: ethers.hexlify(this.functionParameters) });
    return new sdk.ContractFunctionResult({ _createResult: false, bytes: ethers.getBytes(data) });
  });
  patch(sdk.TopicMessageSubmitTransaction, 'executeAll', async function () {
    const at = await time.latest();
    topic.push({ sequenceNumber: topic.length + 1, consensusTimestamp: `${at}.0`, record: JSON.parse(Buffer.from(this.message).toString('utf8')) });
    const sequence = topic.length;
    return [{ getReceipt: async () => ({ topicSequenceNumber: sequence }), getRecord: async () => ({ consensusTimestamp: `${at}.0` }) }];
  });

  return {
    sdk,
    token,
    contract,
    topic,
    publicKeys,
    state: { tokenId: TOKEN_ID, topicId: TOPIC_ID, escrow: { contractId: ESCROW_ID, version: 2, arbiter: ARBITER_ID } },
    balance: async (id) => Number(await token.balanceOf(evm(id))),
    /** Contract logs as the Mirror Node serves them. */
    logs: async () =>
      Promise.all(
        (await ethers.provider.getLogs({ address: contractAddress, fromBlock: 0 })).map(async (l) => ({
          topics: [...l.topics],
          data: l.data,
          timestamp: `${(await ethers.provider.getBlock(l.blockNumber)).timestamp}.0`,
        })),
      ),
    restore: () => patched.forEach(([proto, method, original]) => (original ? Object.defineProperty(proto, method, original) : delete proto[method])),
  };
}

module.exports = { hederaOnEvm, ESCROW_ID, TOKEN_ID, TOPIC_ID, ARBITER_ID };
