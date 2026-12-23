/**
 * Deploys AgentEscrow v2 to testnet, associates it with the credits token, and records it in
 * .hedera-state.json (the previous contract is kept under `previousEscrows`).
 *
 * Disputes are decided by ARBITER_ID: an account whose key this machine need not have. Without
 * it, a new account is created and its key goes to .hedera-arbiter.json, which the marketplace
 * server never reads. Move that file to whoever should arbitrate.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AccountCreateTransaction, ContractCreateTransaction, ContractExecuteTransaction, ContractFunctionParameters,
  FileAppendTransaction, FileContentsQuery, FileCreateTransaction, FileId, Hbar, PrivateKey,
} from '@hiero-ledger/sdk';
import { clientFor, loadState, saveState, root, toEvm } from './common.mjs';

const state = loadState();
const client = clientFor(process.env.OPERATOR_ID!, process.env.OPERATOR_KEY!);
try {
  const arbiter = process.env.ARBITER_ID ?? (await ownArbiter());
  if (state.keys[arbiter]) throw new Error(`${arbiter} is an account of the marketplace server; the arbiter must be independent`);
  const arbiterEvm = await senderAddress(arbiter);
  console.log('arbiter', arbiter);

  const artifact = JSON.parse(readFileSync(resolve(root, 'contracts/artifacts/contracts/AgentEscrow.sol/AgentEscrow.json'), 'utf8'));
  const bytecode: string = artifact.bytecode.replace(/^0x/, '');

  const fileId = process.env.BYTECODE_FILE_ID ? await uploaded(process.env.BYTECODE_FILE_ID, bytecode) : await upload(bytecode);

  const tokenEvm = toEvm(state.tokenId);
  const create = await new ContractCreateTransaction()
    .setBytecodeFileId(fileId)
    .setGas(3_000_000)
    // About $1 plus gas. The cap is in HBAR, so it needs room for a low HBAR price.
    .setMaxTransactionFee(new Hbar(80))
    .setConstructorParameters(new ContractFunctionParameters().addAddress(tokenEvm).addAddress(arbiterEvm))
    .execute(client);
  const contractId = (await create.getReceipt(client)).contractId!;
  console.log('deployed AgentEscrow', contractId.toString());

  // HTS requires the contract to be associated before it can hold the token.
  const assoc = await new ContractExecuteTransaction().setContractId(contractId).setGas(1_000_000).setFunction('associate').execute(client);
  const rec = await assoc.getRecord(client);
  console.log('associate ->', rec.receipt.status.toString());

  saveState({
    ...state,
    escrow: { contractId: contractId.toString(), version: 2, arbiter },
    previousEscrows: [...(state.previousEscrows ?? []), ...(state.escrow ? [state.escrow] : [])],
  });
} finally {
  client.close();
}

/** Transactions are capped at about 6 KB: upload the bytecode as a file, in chunks. */
async function upload(bytecode: string): Promise<FileId> {
  const CHUNK = 4000;
  const first = await new FileCreateTransaction().setKeys([client.operatorPublicKey!]).setContents(bytecode.slice(0, CHUNK)).execute(client);
  const fileId = (await first.getReceipt(client)).fileId!;
  for (let i = CHUNK; i < bytecode.length; i += CHUNK) {
    await (await new FileAppendTransaction().setFileId(fileId).setContents(bytecode.slice(i, i + CHUNK)).execute(client)).getReceipt(client);
  }
  console.log(`uploaded bytecode ${fileId} (if a later step fails, rerun with BYTECODE_FILE_ID=${fileId})`);
  return fileId;
}

/** Reuse an earlier upload, after checking that it is this exact contract. */
async function uploaded(id: string, bytecode: string): Promise<FileId> {
  const contents = await new FileContentsQuery().setFileId(id).execute(client);
  if (Buffer.from(contents).toString('utf8') !== bytecode) throw new Error(`file ${id} does not hold this contract's bytecode`);
  return FileId.fromString(id);
}

/**
 * The address contracts see when this account calls. An account with an EVM alias calls from
 * that alias, not from the address made of its number; using the wrong one would leave the
 * escrow without a working arbiter.
 */
async function senderAddress(accountId: string): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const res = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/accounts/${accountId}?transactions=false`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    const address = res?.ok ? ((await res.json()) as { evm_address?: string }).evm_address : undefined;
    if (address) return address;
    await new Promise((r) => setTimeout(r, 2000)); // a new account takes seconds to appear
  }
  throw new Error(`cannot read account ${accountId} from the Mirror Node`);
}

async function ownArbiter(): Promise<string> {
  const path = resolve(root, '.hedera-arbiter.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')).accountId;
  const key = PrivateKey.generateECDSA();
  const res = await new AccountCreateTransaction().setKeyWithoutAlias(key.publicKey).setInitialBalance(new Hbar(10)).execute(client);
  const accountId = (await res.getReceipt(client)).accountId!.toString();
  writeFileSync(path, JSON.stringify({ accountId, key: key.toStringDer() }, null, 2), { mode: 0o600, flag: 'wx' });
  return accountId;
}
