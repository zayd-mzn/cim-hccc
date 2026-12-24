/**
 * LocalSigner — runs on the AGENT's side and is the only place its private key exists.
 *
 * The marketplace server prepares messages and transactions and asks the agent to sign them.
 * A dishonest server could slip in something else ("transfer everything to me"), so nothing
 * is signed on trust. Each request is decoded and must be a step of the tool call the agent
 * itself just made, for the same job, within its budget. Anything else is refused.
 */
import {
  AccountAllowanceApproveTransaction,
  ContractExecuteTransaction,
  PrivateKey,
  Transaction,
} from '@hiero-ledger/sdk';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { contentHash, contractJobRef, sha256Hex, type AgentMessage } from '@agent-market/protocol';
import type { SigningRequest } from './client.js';
import { EXTERNAL_MAX_FEE_HBAR } from './sdk-client.js';

/** The tool call during which the server asks for a signature. */
export interface ToolContext {
  tool: string;
  args: Record<string, unknown>;
}

export interface LocalSignerOptions {
  /** DER private key. Omit to generate a new one. */
  privateKey?: string;
  /** Escrow contract the agent agrees to use. */
  escrowId: string;
  /** Credits token. */
  tokenId: string;
  /** Most credits this signer will ever commit in total. */
  maxSpend: number;
  /** Provider accounts this agent may pay. Default: whichever it sent the request to. */
  providers?: string[];
  /** Refuse to pay with less time than this to check the delivery. Default 300. */
  minReviewSecs?: number;
  /** Refuse to lock credits for a delivery further away than this. Default 7 days. */
  maxDeliverySecs?: number;
  /** Clock, ms. For tests. */
  now?: () => number;
}

/** What a transaction would do. */
interface ContractCall {
  contractId: string;
  payer: string;
  fn: string;
  jobRef: string;
  resultHash?: string;
  provider?: string;
  amount?: number;
  deadline?: number;
  reviewWindow?: number;
}

/** Per tool: contract calls and message types that belong to it. */
const STEPS: Record<string, { calls: string[]; messages: AgentMessage['type'][] }> = {
  request_service: { calls: [], messages: ['request'] },
  make_offer: { calls: [], messages: ['offer'] },
  pay_for_job: { calls: ['fund'], messages: ['accept', 'pay'] },
  submit_delivery: { calls: ['deliver'], messages: ['deliver'] },
  confirm_delivery: { calls: ['accept', 'dispute'], messages: ['confirm'] },
  claim_payment: { calls: ['claim'], messages: [] },
  refund_job: { calls: ['refund'], messages: [] },
  log_decision: { calls: [], messages: ['decision'] },
};

/** ABI of the calls an agent makes: position of each argument, in 32-byte words. */
const ABI: Record<string, { name: string; jobRef: number; resultHash?: number; words: number }> = Object.fromEntries(
  [
    { signature: 'fund(bytes32,address,uint256,uint64,uint64)', name: 'fund', jobRef: 0, words: 5 },
    { signature: 'deliver(address,bytes32,bytes32)', name: 'deliver', jobRef: 1, resultHash: 2, words: 3 },
    { signature: 'accept(bytes32)', name: 'accept', jobRef: 0, words: 1 },
    { signature: 'claim(address,bytes32)', name: 'claim', jobRef: 1, words: 2 },
    { signature: 'dispute(bytes32,bytes32)', name: 'dispute', jobRef: 0, words: 2 },
    { signature: 'refund(bytes32)', name: 'refund', jobRef: 0, words: 1 },
  ].map(({ signature, ...abi }) => [bytesToHex(keccak_256(utf8ToBytes(signature))).slice(0, 8), abi]),
);

export class LocalSigner {
  /** Raw public key, hex: pass it to register_agent. */
  readonly publicKey: string;
  private readonly key: PrivateKey;
  /** Credits committed per job, so a retried payment is not counted twice. */
  private readonly spent = new Map<string, number>();
  /** Who each requested job was addressed to, by job ref. */
  private readonly requested = new Map<string, string>();

  constructor(private readonly opts: LocalSignerOptions) {
    this.key = opts.privateKey ? PrivateKey.fromStringDer(opts.privateKey) : PrivateKey.generateECDSA();
    this.publicKey = this.key.publicKey.toStringRaw();
  }

  /** DER, for the agent to store. */
  exportPrivateKey(): string {
    return this.key.toStringDer();
  }

  /** Sign `request` if it belongs to `context`. Throws, saying why, otherwise. */
  readonly sign = async (request: SigningRequest, context: ToolContext): Promise<string> => {
    const steps = STEPS[context.tool];
    if (!steps) throw refuse(`${context.tool} needs no signature`);

    if (request.kind === 'message') {
      this.checkMessage(request.message, request.accountId, steps.messages, context.args);
      const hash = contentHash(request.message);
      return this.signBytes(hexToBytes(hash));
    }

    const raw = Buffer.from(request.transaction, 'hex');
    if (raw[0] === 0x7b /* "{": the in-memory network */) {
      this.checkCall(parseSimulated(raw), request.accountId, steps.calls, context.args);
      return this.signBytes(raw);
    }
    const tx = Transaction.fromBytes(raw);
    this.checkTransaction(tx, request.accountId, steps.calls, context.args);
    // Sign what was just inspected, not the bytes the server says belong to it.
    let signature = '';
    await tx.signWith(this.key.publicKey, async (body) => {
      if (signature) throw refuse('the transaction has more than one body');
      signature = this.signBytes(body);
      return Buffer.from(signature, 'hex');
    });
    return signature;
  };

  private signBytes(bytes: Uint8Array): string {
    return bytesToHex(this.key.sign(bytes));
  }

  private checkMessage(m: AgentMessage, self: string, allowed: string[], args: Record<string, unknown>): void {
    if (!allowed.includes(m.type)) throw refuse(`a "${m.type}" message is not part of this step`);
    if (m.fromAgent !== self) throw refuse('the message is from another account');
    if (args.jobId !== undefined && m.jobId !== args.jobId) throw refuse('the message is about another job');
    const provider = this.requested.get(contractJobRef(m.jobId));
    if ((m.type === 'accept' || m.type === 'pay') && m.toAgent !== provider) throw refuse('the job was not requested from this provider');
    const p = m.payload as unknown as Record<string, unknown>;
    if (m.type === 'confirm' && (p.verdict === 'accepted') !== (args.accept === true)) throw refuse('the verdict is not the one given');
    if (m.type === 'deliver' && p.resultHash !== sha256Hex(String(args.data))) throw refuse('the hash is not of the data delivered');
    if (m.type === 'offer' && p.price !== args.price) throw refuse('the price is not the one given to make_offer');
    if (m.type === 'decision' && p.rationale !== args.rationale) throw refuse('the rationale was changed');
    if (m.type === 'request' && (p.capability !== args.capability || JSON.stringify(p.spec) !== JSON.stringify(args.spec))) {
      throw refuse('the request was changed');
    }
    if (m.type === 'request') {
      if (this.opts.providers && !this.opts.providers.includes(m.toAgent)) throw refuse(`${m.toAgent} is not an approved provider`);
      this.requested.set(contractJobRef(m.jobId), m.toAgent);
    }
    if (m.type === 'accept') this.checkBudget(m.jobId, Number(p.acceptedPrice));
    if (m.type === 'pay') {
      const paid = this.spent.get(contractJobRef(m.jobId));
      // Unknown after a restart: the payment then happened in an earlier process.
      if (paid !== undefined && p.amount !== paid) throw refuse('the amount is not what was paid');
      this.checkBudget(m.jobId, Number(p.amount));
    }
  }

  private checkTransaction(tx: Transaction, self: string, allowed: string[], args: Record<string, unknown>): void {
    const fee = tx.maxTransactionFee?.toBigNumber().toNumber() ?? Infinity;
    if (fee > EXTERNAL_MAX_FEE_HBAR) throw refuse(`the fee could reach ${fee} HBAR`);

    if (tx instanceof AccountAllowanceApproveTransaction) {
      const [approval, ...more] = tx.tokenApprovals;
      if (!approval || more.length || tx.hbarApprovals.length || tx.tokenNftApprovals.length) throw refuse('unexpected allowances');
      if (!allowed.includes('fund')) throw refuse('an allowance is not part of this step');
      if (approval.tokenId.toString() !== this.opts.tokenId) throw refuse('the allowance is for another token');
      if (approval.ownerAccountId?.toString() !== self) throw refuse('the allowance is on another account');
      if (approval.spenderAccountId?.toString() !== this.opts.escrowId) throw refuse('the allowance is not for the escrow');
      this.checkBudget(String(args.jobId), approval.amount?.toNumber() ?? Infinity);
      return;
    }
    if (tx instanceof ContractExecuteTransaction) {
      if ((tx.payableAmount?.toTinybars().toNumber() ?? 0) !== 0) throw refuse('the call would send HBAR');
      this.checkCall(
        {
          contractId: tx.contractId?.toString() ?? '',
          payer: tx.transactionId?.accountId?.toString() ?? '',
          ...decodeCall(tx.functionParameters ?? new Uint8Array()),
        },
        self,
        allowed,
        args,
      );
      return;
    }
    throw refuse(`unexpected transaction ${tx.constructor.name}`);
  }

  private checkCall(call: ContractCall, self: string, allowed: string[], args: Record<string, unknown>): void {
    if (call.contractId !== this.opts.escrowId) throw refuse(`it calls ${call.contractId}, not the escrow`);
    if (call.payer !== self) throw refuse('it acts as another account');
    if (!allowed.includes(call.fn)) throw refuse(`"${call.fn}" is not part of this step`);
    if (call.jobRef !== contractJobRef(String(args.jobId))) throw refuse('it is about another job');
    if (call.fn === 'accept' && args.accept !== true) throw refuse('it would pay for a delivery the agent rejected');
    if (call.fn === 'dispute' && args.accept !== false) throw refuse('it would dispute a delivery the agent accepted');
    if (call.fn === 'deliver' && call.resultHash !== sha256Hex(String(args.data))) throw refuse('the hash is not of the data delivered');
    if (call.fn === 'fund') {
      // Without these, a dishonest server could pay itself, or leave no time to object.
      const provider = this.requested.get(call.jobRef);
      if (!provider || call.provider !== provider) throw refuse('it would not pay the provider this job was requested from');
      const minReview = this.opts.minReviewSecs ?? 300;
      if (!(call.reviewWindow! >= minReview)) throw refuse(`it leaves less than ${minReview} s to check the delivery`);
      const latest = (this.opts.now ?? Date.now)() / 1000 + (this.opts.maxDeliverySecs ?? 7 * 86_400);
      if (!(call.deadline! <= latest)) throw refuse('it would lock the credits for too long');
      this.checkBudget(String(args.jobId), call.amount ?? Infinity);
      this.spent.set(call.jobRef, call.amount!);
    }
  }

  private checkBudget(jobId: string, amount: number): void {
    const ref = contractJobRef(jobId);
    let others = 0;
    for (const [job, credits] of this.spent) if (job !== ref) others += credits;
    // Written this way round so that NaN is refused too.
    if (!(amount > 0 && others + amount <= this.opts.maxSpend)) {
      throw refuse(`${amount} credits would exceed the budget (${this.opts.maxSpend - others} left)`);
    }
  }
}

const refuse = (why: string) => new Error(`refused to sign: ${why}`);

function decodeCall(data: Uint8Array): Omit<ContractCall, 'contractId' | 'payer'> {
  const hex = bytesToHex(data);
  const abi = ABI[hex.slice(0, 8)];
  if (!abi || hex.length !== 8 + abi.words * 64) throw refuse('unknown contract call');
  const word = (i: number) => hex.slice(8 + i * 64, 8 + (i + 1) * 64);
  return {
    fn: abi.name,
    jobRef: `0x${word(abi.jobRef)}`,
    ...(abi.name === 'fund'
      ? { provider: accountOf(word(1)), amount: number(word(2)), deadline: number(word(3)), reviewWindow: number(word(4)) }
      : {}),
    ...(abi.resultHash === undefined ? {} : { resultHash: word(abi.resultHash) }),
  };
}

const number = (word: string) => Number(BigInt(`0x${word}`));

/** The account behind an address made of its number, as this marketplace uses. */
const accountOf = (word: string) => (/^0{40}/.test(word) ? `0.0.${BigInt(`0x${word}`)}` : `0x${word.slice(24)}`);

/** A call on the in-memory network. Its JSON can never be valid transaction bytes. */
function parseSimulated(raw: Uint8Array): ContractCall {
  const call = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
  if (call.simulated !== true) throw refuse('unknown request');
  return {
    contractId: String(call.contractId),
    payer: String(call.payer),
    fn: String(call.function),
    jobRef: String(call.jobRef),
    provider: call.provider as string | undefined,
    amount: call.amount as number | undefined,
    deadline: call.deadline as number | undefined,
    reviewWindow: call.reviewWindow as number | undefined,
    resultHash: call.resultHash as string | undefined,
  };
}
