/** A dishonest marketplace server tries to get things signed. */
import { afterAll, describe, expect, it } from 'vitest';
import {
  AccountAllowanceApproveTransaction,
  AccountId,
  AccountUpdateTransaction,
  Client,
  ContractExecuteTransaction,
  ContractFunctionParameters,
  Hbar,
  PrivateKey,
  TransactionId,
  TransferTransaction,
  type Transaction,
} from '@hiero-ledger/sdk';
import {
  buildAccept,
  buildConfirm,
  buildPay,
  buildRequest,
  contentHash,
  contractJobRef,
  parsePublicKey,
  sha256Hex,
  verifyBytes,
  type AgentMessage,
} from '@agent-market/protocol';
import { LocalSigner } from '../src/local-signer.js';
import type { SigningRequest } from '../src/client.js';

const [ME, OTHER, ESCROW, TOKEN] = ['0.0.7', '0.0.8', '0.0.50', '0.0.60'] as const;
const JOB = '11111111-1111-4111-8111-111111111111';
const JOB2 = '22222222-2222-4222-8222-222222222222';
const client = Client.forTestnet().setOperator('0.0.2', PrivateKey.generateECDSA());
afterAll(() => client.close());

const bytes32 = (hex: string) => Buffer.from(hex.replace('0x', ''), 'hex');
const ref = (job: string) => bytes32(contractJobRef(job));
const newSigner = (maxSpend = 100, more = {}) => new LocalSigner({ escrowId: ESCROW, tokenId: TOKEN, maxSpend, ...more });
const asking = { tool: 'request_service', args: { capability: 'd', spec: {} } };
const ask = (jobId: string, toAgent: string = OTHER) => message(buildRequest({ jobId, fromAgent: ME, toAgent }, { capability: 'd', spec: {} }));
/** A signer that has requested both jobs from OTHER. */
async function signer(maxSpend = 100) {
  const s = newSigner(maxSpend);
  for (const job of [JOB, JOB2]) await s.sign(ask(job), asking);
  return s;
}

function request(tx: Transaction, fee = 10): SigningRequest {
  tx.setNodeAccountIds([new AccountId(3)]).setMaxTransactionFee(new Hbar(fee)).freezeWith(client);
  return { kind: 'transaction', accountId: ME, bytes: '', transaction: Buffer.from(tx.toBytes()).toString('hex') };
}
const call = (fn: string, params: ContractFunctionParameters, o: { payer?: string; to?: string } = {}) =>
  new ContractExecuteTransaction()
    .setContractId(o.to ?? ESCROW)
    .setGas(1_000_000)
    .setFunction(fn, params)
    .setTransactionId(TransactionId.generate(o.payer ?? ME));
const soon = Math.floor(Date.now() / 1000) + 3600;
const fund = (amount: number, job = JOB, { provider = '8', deadline = soon, review = 600 } = {}) =>
  call('fund', new ContractFunctionParameters().addBytes32(ref(job)).addAddress('0x' + provider.padStart(40, '0')).addUint256(amount).addUint64(deadline).addUint64(review));
const message = (m: AgentMessage): SigningRequest => ({ kind: 'message', accountId: ME, bytes: contentHash(m), message: m });

const paying = { tool: 'pay_for_job', args: { jobId: JOB } };
const accepting = { tool: 'confirm_delivery', args: { jobId: JOB, accept: true } };
const id = { jobId: JOB, fromAgent: ME, toAgent: OTHER };

describe('LocalSigner signs its own steps', () => {
  it('a payment: the signature is valid for the transaction it inspected', async () => {
    const s = await signer();
    const tx = fund(40);
    const signature = await s.sign(request(tx), paying);
    let body: Uint8Array | undefined;
    await tx.signWith(PrivateKey.generateECDSA().publicKey, async (b) => ((body = b), new Uint8Array(64)));
    expect(verifyBytes(body!, signature, parsePublicKey(s.publicKey))).toBe(true);
  });

  it('allowances, messages and verdicts', async () => {
    const s = await signer();
    await s.sign(request(new AccountAllowanceApproveTransaction().approveTokenAllowance(TOKEN, ME, ESCROW, 40)), paying);
    await s.sign(message(buildAccept(id, { acceptedPrice: 40 })), paying);
    await s.sign(request(fund(40)), paying);
    const pay = buildPay(id, { amount: 40, txId: 't', contractJobRef: contractJobRef(JOB) });
    const signature = await s.sign(message(pay), paying);
    expect(verifyBytes(bytes32(contentHash(pay)), signature, parsePublicKey(s.publicKey))).toBe(true);
    await s.sign(request(call('accept', new ContractFunctionParameters().addBytes32(ref(JOB)))), accepting);
  });

  it('works with a stored key, ED25519 included', async () => {
    const key = PrivateKey.generateED25519();
    const s = new LocalSigner({ privateKey: key.toStringDer(), escrowId: ESCROW, tokenId: TOKEN, maxSpend: 1 });
    expect(parsePublicKey(s.publicKey).type).toBe('ED25519');
    expect(s.exportPrivateKey()).toBe(key.toStringDer());
    const m = buildRequest(id, { capability: 'd', spec: {} });
    const signature = await s.sign(message(m), { tool: 'request_service', args: { capability: 'd', spec: {} } });
    expect(verifyBytes(bytes32(contentHash(m)), signature, parsePublicKey(s.publicKey))).toBe(true);
  });
});

describe('LocalSigner refuses everything else', () => {
  const accept = (job: string) => call('accept', new ContractFunctionParameters().addBytes32(ref(job)));
  const allow = (token: string, owner: string, spender: string, amount: number) =>
    new AccountAllowanceApproveTransaction().approveTokenAllowance(token, owner, spender, amount);

  it.each<[string, () => SigningRequest, { tool: string; args: Record<string, unknown> }, RegExp]>([
    ['a token transfer', () => request(new TransferTransaction().addTokenTransfer(TOKEN, ME, -5).addTokenTransfer(TOKEN, OTHER, 5)), paying, /unexpected transaction/],
    ['changing the account key', () => request(new AccountUpdateTransaction().setAccountId(ME)), paying, /unexpected transaction/],
    ['another contract', () => request(call('accept', new ContractFunctionParameters().addBytes32(ref(JOB)), { to: '0.0.666' })), accepting, /not the escrow/],
    ['sending HBAR along', () => request(accept(JOB).setPayableAmount(5)), accepting, /send HBAR/],
    ['an excessive fee', () => request(accept(JOB), 50), accepting, /fee/],
    ['accepting during a payment', () => request(accept(JOB)), paying, /not part of this step/],
    ['accepting another job', () => request(accept(JOB2)), accepting, /another job/],
    ['accepting what the agent rejected', () => request(accept(JOB)), { tool: 'confirm_delivery', args: { jobId: JOB, accept: false } }, /rejected/],
    ['paying someone else', () => request(fund(40, JOB, { provider: '9' })), paying, /not pay the provider/],
    ['no time to check the delivery', () => request(fund(40, JOB, { review: 1 })), paying, /to check the delivery/],
    ['locking the credits for years', () => request(fund(40, JOB, { deadline: soon + 1e8 })), paying, /too long/],
    ['a payment message to someone else', () => message(buildAccept({ ...id, toAgent: '0.0.9' }, { acceptedPrice: 1 })), paying, /not requested from/],
    ['paying over budget', () => request(fund(101)), paying, /exceed the budget/],
    ['an unlimited allowance', () => request(allow(TOKEN, ME, ESCROW, 1e15)), paying, /exceed the budget/],
    ['an allowance for a stranger', () => request(allow(TOKEN, ME, OTHER, 5)), paying, /not for the escrow/],
    ['an allowance on another token', () => request(allow('0.0.61', ME, ESCROW, 5)), paying, /another token/],
    ['an allowance with HBAR hidden in it', () => request(allow(TOKEN, ME, ESCROW, 5).approveHbarAllowance(ME, OTHER, new Hbar(5))), paying, /unexpected allowances/],
    ['an unknown function', () => request(call('associate', new ContractFunctionParameters())), accepting, /unknown contract call/],
    ['signing as someone else', () => request(call('accept', new ContractFunctionParameters().addBytes32(ref(JOB)), { payer: OTHER })), accepting, /another account/],
    ['a verdict it did not give', () => message(buildConfirm(id, { resultHash: 'h', verdict: 'disputed' })), accepting, /verdict/],
    ['a message from someone else', () => message(buildAccept({ ...id, fromAgent: OTHER }, { acceptedPrice: 1 })), paying, /another account/],
    ['a changed request', () => message(buildRequest(id, { capability: 'd', spec: { rows: 9 } })), { tool: 'request_service', args: { capability: 'd', spec: {} } }, /changed/],
    ['anything during a read-only tool', () => request(accept(JOB)), { tool: 'get_delivery', args: { jobId: JOB } }, /needs no signature/],
    ['a delivery hash that is not of its data', () => request(call('deliver', new ContractFunctionParameters().addAddress('0x' + '9'.padStart(40, '0')).addBytes32(ref(JOB)).addBytes32(bytes32(sha256Hex('other'))))), { tool: 'submit_delivery', args: { jobId: JOB, data: 'mine' } }, /not of the data/],
  ])('%s', async (_name, make, context, reason) => {
    await expect((await signer()).sign(make(), context)).rejects.toThrow(reason);
  });

  it('pays only for jobs it requested, from approved providers', async () => {
    await expect(newSigner().sign(request(fund(40)), paying)).rejects.toThrow('requested from');
    const picky = newSigner(100, { providers: [OTHER] });
    await expect(picky.sign(ask(JOB, '0.0.9'), asking)).rejects.toThrow('not an approved provider');
    await picky.sign(ask(JOB), asking);
    await picky.sign(request(fund(40)), paying);
  });

  it('counts the budget over all jobs, but a retried payment once', async () => {
    const s = await signer(100);
    await s.sign(request(fund(60)), paying);
    await s.sign(request(fund(60)), paying);
    await expect(s.sign(request(fund(41, JOB2)), { tool: 'pay_for_job', args: { jobId: JOB2 } })).rejects.toThrow('40 left');
    await s.sign(request(fund(40, JOB2)), { tool: 'pay_for_job', args: { jobId: JOB2 } });
  });

  it('is not fooled by a harmless message shown next to other bytes', async () => {
    const m = buildAccept(id, { acceptedPrice: 1 });
    const s = await signer();
    const signature = await s.sign({ ...message(m), bytes: 'ff'.repeat(32) } as SigningRequest, paying);
    const key = parsePublicKey(s.publicKey);
    expect(verifyBytes(bytes32('ff'.repeat(32)), signature, key)).toBe(false);
    expect(verifyBytes(bytes32(contentHash(m)), signature, key)).toBe(true);
  });
});
