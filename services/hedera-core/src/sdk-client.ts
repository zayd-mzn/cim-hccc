/**
 * SdkHederaClient — the real, testnet-backed HederaClient (Abdellah).
 *
 * Implements the interface in client.ts. This is the ONLY file that imports the
 * Hedera SDK (@hiero-ledger/sdk is the renamed @hashgraph/sdk).
 *
 * It holds the operator's key and the keys of the accounts it generated itself. An agent can
 * instead bring a public key: then this process never sees the private one and asks the
 * agent to sign (attachSigner).
 * Signing: ECDSA over the 32 raw bytes of contentHash(message) (sha256, from protocol).
 */
import {
  AccountAllowanceApproveTransaction,
  AccountCreateTransaction,
  ContractCallQuery,
  ContractExecuteTransaction,
  ContractFunctionParameters,
  ContractId,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  PublicKey,
  TokenCreateTransaction,
  TokenSupplyType,
  TokenType,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
  Transaction,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk';
import { contentHash, parsePublicKey, toHcsRecord, verifyWithKey, type AccountKey, type AgentMessage } from '@agent-market/protocol';
import {
  ESCROW_VERSION,
  STATUS_NAMES,
  assertCredits,
  jobRef,
  type EscrowClient,
  type EscrowJob,
  type EscrowRef,
  type EscrowTxResult,
  type FundInput,
} from './escrow.js';
import type {
  ExternalSigner,
  HederaAccount,
  HederaClient,
  HcsSubmitResult,
  TokenTransferResult,
} from './client.js';

/** Serializable state so keys/ids survive between runs (persist OUTSIDE git). */
export interface SdkClientState {
  tokenId?: string;
  topicId?: string;
  /** `version` is absent for the v1 contract, which this client no longer speaks. */
  escrow?: { contractId: string; version?: number; arbiter?: string };
  /** accountId -> DER private key */
  keys: Record<string, string>;
}

const MIRROR = 'https://testnet.mirrornode.hedera.com';
/** The most chunks one audit record may take (1 KB each). */
const MAX_HCS_CHUNKS = 10;
/** The most a transaction signed by its owner may cost. LocalSigner refuses more. */
export const EXTERNAL_MAX_FEE_HBAR = 10;

export interface SdkClientOptions {
  /** HBAR given to each new account, so it can pay for its own transactions. */
  initialHbar?: number;
  /**
   * Called with the new state right after an account is created and BEFORE its id
   * is returned. Persist it: the private key exists nowhere else.
   */
  onStateChange?: (state: SdkClientState) => void | Promise<void>;
}

export class SdkHederaClient implements HederaClient, EscrowClient {
  private readonly client: Client;
  private readonly operatorId: string;
  private readonly keys = new Map<string, PrivateKey>();
  private readonly external = new Map<string, { key: PublicKey; sign: ExternalSigner }>();
  tokenId?: string;
  topicId?: string;
  private escrowState?: SdkClientState['escrow'];

  constructor(
    operatorId: string,
    operatorKeyDer: string,
    state?: SdkClientState,
    private readonly options: SdkClientOptions = {},
  ) {
    this.operatorId = operatorId;
    const opKey = PrivateKey.fromStringDer(operatorKeyDer);
    this.client = Client.forTestnet();
    this.client.setOperator(AccountId.fromString(operatorId), opKey);
    this.client.setDefaultMaxTransactionFee(new Hbar(20));
    this.keys.set(operatorId, opKey);
    if (state) {
      this.tokenId = state.tokenId;
      this.topicId = state.topicId;
      this.escrowState = state.escrow;
      for (const [id, der] of Object.entries(state.keys)) {
        this.keys.set(id, PrivateKey.fromStringDer(der));
      }
    }
  }

  static fromEnv(state?: SdkClientState, options?: SdkClientOptions): SdkHederaClient {
    const id = process.env.OPERATOR_ID;
    const key = process.env.OPERATOR_KEY;
    if (!id || !key) throw new Error('OPERATOR_ID and OPERATOR_KEY must be set');
    return new SdkHederaClient(id, key, state, options);
  }

  exportState(): SdkClientState {
    const keys: Record<string, string> = {};
    for (const [id, k] of this.keys) if (id !== this.operatorId) keys[id] = k.toStringDer();
    return {
      tokenId: this.tokenId,
      topicId: this.topicId,
      escrow: this.escrowState,
      keys,
    };
  }

  /** Credits token: whole units (0 decimals) so amounts equal what agents see. Operator = treasury. */
  async createToken(name = 'Agent Credits', symbol = 'ACR'): Promise<{ tokenId: string }> {
    const opKey = this.keyOf(this.operatorId);
    const res = await new TokenCreateTransaction()
      .setTokenName(name)
      .setTokenSymbol(symbol)
      .setTokenType(TokenType.FungibleCommon)
      .setDecimals(0)
      .setInitialSupply(1_000_000)
      .setSupplyType(TokenSupplyType.Infinite)
      .setTreasuryAccountId(this.operatorId)
      .setSupplyKey(opKey.publicKey)
      .setAdminKey(opKey.publicKey)
      .execute(this.client);
    const receipt = await res.getReceipt(this.client);
    this.tokenId = receipt.tokenId!.toString();
    return { tokenId: this.tokenId };
  }

  /** No submit key: every agent writes its own signed message; the signature is the authority. */
  async createTopic(memo = 'agent-market-audit'): Promise<{ topicId: string }> {
    const res = await new TopicCreateTransaction()
      .setTopicMemo(memo)
      .setAdminKey(this.keyOf(this.operatorId).publicKey)
      .execute(this.client);
    const receipt = await res.getReceipt(this.client);
    this.topicId = receipt.topicId!.toString();
    return { topicId: this.topicId };
  }

  /** New ECDSA account, auto-associates any token (no manual association step). */
  async createAccount(_label = 'agent', ownKey?: string): Promise<HederaAccount> {
    const key = ownKey ? undefined : PrivateKey.generateECDSA();
    const publicKey = key?.publicKey ?? toSdkKey(parsePublicKey(ownKey!));
    const res = await new AccountCreateTransaction()
      .setKeyWithoutAlias(publicKey)
      .setInitialBalance(new Hbar(this.options.initialHbar ?? 10))
      .setMaxAutomaticTokenAssociations(-1)
      .execute(this.client);
    const accountId = (await res.getReceipt(this.client)).accountId!.toString();
    if (key) {
      this.keys.set(accountId, key);
      await this.options.onStateChange?.(this.exportState());
    }
    return { accountId, publicKey: publicKey.toStringRaw() };
  }

  attachSigner(accountId: string, publicKey: string, sign: ExternalSigner): void {
    this.external.set(accountId, { key: toSdkKey(parsePublicKey(publicKey)), sign });
  }

  async grantCredits(accountId: string, amount: number): Promise<void> {
    await this.transferToken(this.operatorId, accountId, amount);
  }

  async transferToken(from: string, to: string, amount: number): Promise<TokenTransferResult> {
    if (!this.tokenId) throw new Error('credits token not created yet');
    assertCredits(amount);
    const signed = await this.signAs(from, new TransferTransaction()
      .addTokenTransfer(this.tokenId, from, -amount)
      .addTokenTransfer(this.tokenId, to, amount));
    const res = await signed.execute(this.client);
    await res.getReceipt(this.client);
    return { txId: res.transactionId.toString(), tokenId: this.tokenId, from, to, amount };
  }

  async submitHcsMessage(topicId: string, message: AgentMessage): Promise<HcsSubmitResult> {
    const signed: AgentMessage = message.signature
      ? message
      : { ...message, signature: await this.signMessage(message.fromAgent, message) };
    const record = toHcsRecord(signed);
    const chunks = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(JSON.stringify(record))
      .setMaxChunks(MAX_HCS_CHUNKS)
      .executeAll(this.client);
    // Every chunk must reach consensus, or readers can never join the record.
    for (const chunk of chunks.slice(0, -1)) await chunk.getReceipt(this.client);
    const last = chunks.at(-1)!;
    const receipt = await last.getReceipt(this.client);
    const rec = await last.getRecord(this.client);
    return {
      topicId,
      consensusTimestamp: rec.consensusTimestamp.toString(),
      sequenceNumber: Number(receipt.topicSequenceNumber ?? 0),
      record,
    };
  }

  async signMessage(accountId: string, message: AgentMessage): Promise<string> {
    const bytes = contentHash(message);
    const external = this.external.get(accountId);
    if (external) return external.sign({ kind: 'message', accountId, bytes, message });
    return Buffer.from(this.keyOf(accountId).sign(Buffer.from(bytes, 'hex'))).toString('hex');
  }

  /**
   * Checks the signature against the sender's on-ledger key. An unknown account is a failed
   * check; an unreachable Mirror Node throws, so an outage is never mistaken for a forgery.
   */
  async verifyMessage(message: AgentMessage): Promise<boolean> {
    const key = await this.accountKey(message.fromAgent);
    return key !== null && verifyWithKey(message, key);
  }

  /** Mirror Node read (consensus-final, but may lag the latest transfer by a few seconds). */
  async balanceOf(accountId: string): Promise<number> {
    if (!this.tokenId) return 0;
    const j = (await mirrorGet(`/api/v1/accounts/${accountId}/tokens?token.id=${this.tokenId}`)) as { tokens?: { token_id: string; balance: number }[] } | null;
    return j?.tokens?.find((t) => t.token_id === this.tokenId)?.balance ?? 0;
  }

  // ------------------------------------------------------------------ escrow

  get escrowAddress(): string {
    return this.escrow().toString();
  }

  /** Consumer approves the contract to pull `amount` credits, then funds the job. */
  async fundJob(input: FundInput): Promise<EscrowTxResult> {
    assertCredits(input.amount);
    if (!this.tokenId) throw new Error('credits token not created yet');
    const allowance = await this.signAs(input.consumerId, new AccountAllowanceApproveTransaction()
      .approveTokenAllowance(this.tokenId, input.consumerId, this.escrowAddress, input.amount));
    await (await allowance.execute(this.client)).getReceipt(this.client);

    return this.call('fund', input.consumerId, input.jobId, new ContractFunctionParameters()
      .addBytes32(this.ref(input.jobId))
      .addAddress(evm(input.providerId))
      .addUint256(input.amount)
      .addUint64(input.deadline)
      .addUint64(input.reviewWindow));
  }

  async deliverJob(ref: EscrowRef, resultHash: string): Promise<EscrowTxResult> {
    return this.call('deliver', ref.providerId, ref.jobId, this.slot(ref).addBytes32(bytes32(resultHash)));
  }

  async acceptJob(ref: EscrowRef): Promise<EscrowTxResult> {
    return this.call('accept', ref.consumerId, ref.jobId, new ContractFunctionParameters().addBytes32(this.ref(ref.jobId)));
  }

  async claimJob(ref: EscrowRef): Promise<EscrowTxResult> {
    return this.call('claim', ref.providerId, ref.jobId, this.slot(ref));
  }

  async disputeJob(ref: EscrowRef, reasonHash: string): Promise<EscrowTxResult> {
    return this.call('dispute', ref.consumerId, ref.jobId, new ContractFunctionParameters()
      .addBytes32(this.ref(ref.jobId))
      .addBytes32(bytes32(reasonHash)));
  }

  async resolveJob(ref: EscrowRef, payProvider: boolean): Promise<EscrowTxResult> {
    const arbiter = this.escrowState?.arbiter;
    if (!arbiter) throw new Error('no escrow.arbiter in state');
    return this.call('resolve', arbiter, ref.jobId, this.slot(ref).addBool(payProvider));
  }

  async refundJob(ref: EscrowRef): Promise<EscrowTxResult> {
    return this.call('refund', ref.consumerId, ref.jobId, new ContractFunctionParameters().addBytes32(this.ref(ref.jobId)));
  }

  async getJob(ref: Pick<EscrowRef, 'jobId' | 'consumerId'>): Promise<EscrowJob> {
    const r = await new ContractCallQuery()
      .setContractId(this.escrow())
      .setGas(200_000)
      .setFunction('jobs', this.slot(ref))
      .execute(this.client);
    const status = STATUS_NAMES[r.getUint8(5)];
    if (!status) throw new Error(`unknown escrow status ${r.getUint8(5)}`);
    return {
      provider: status === 'None' ? '' : fromEvm(r.getAddress(0)),
      amount: r.getUint256(1).toNumber(),
      deadline: r.getUint64(2).toNumber(),
      reviewWindow: r.getUint64(3).toNumber(),
      actionBy: r.getUint64(4).toNumber(),
      status,
      resultHash: Buffer.from(r.getBytes32(6)).toString('hex').replace(/^0+$/, ''),
    };
  }

  private escrow(): ContractId {
    if (!this.escrowState) throw new Error('escrow contract not deployed (run: pnpm deploy:escrow)');
    if (this.escrowState.version !== ESCROW_VERSION) {
      throw new Error(
        `escrow ${this.escrowState.contractId} is v${this.escrowState.version ?? 1}; this client needs v${ESCROW_VERSION} (run: pnpm deploy:escrow)`,
      );
    }
    return ContractId.fromString(this.escrowState.contractId);
  }

  /** (consumer, jobId): how the contract addresses a job. */
  private slot(ref: Pick<EscrowRef, 'jobId' | 'consumerId'>): ContractFunctionParameters {
    return new ContractFunctionParameters().addAddress(evm(ref.consumerId)).addBytes32(this.ref(ref.jobId));
  }

  private ref(jobId: string): Uint8Array {
    return Buffer.from(jobRef(jobId).slice(2), 'hex');
  }

  /** Executes a contract call AS `accountId` (msg.sender = that account). */
  private async call(fn: string, accountId: string, jobId: string, params: ContractFunctionParameters): Promise<EscrowTxResult> {
    const tx = await this.signAs(accountId, new ContractExecuteTransaction()
      .setContractId(this.escrow())
      .setGas(1_000_000)
      .setFunction(fn, params)
      // msg.sender in the contract is the tx PAYER, so the acting account must pay.
      .setTransactionId(TransactionId.generate(accountId)));
    const res = await tx.execute(this.client);
    await res.getReceipt(this.client);
    return { txId: res.transactionId.toString(), contractJobRef: jobRef(jobId) };
  }

  close(): void {
    this.client.close();
  }

  /** Freeze a transaction and sign it as `accountId`: with its key, or by asking its holder. */
  private async signAs<T extends Transaction>(accountId: string, tx: T): Promise<T> {
    const external = this.external.get(accountId);
    if (!external) return (await tx.freezeWith(this.client).sign(this.keyOf(accountId))) as T;

    // One node, so there is exactly one body to sign. The longer validity leaves time to do it.
    const nodes = Object.values(this.client.network) as AccountId[];
    tx.setNodeAccountIds([nodes[Math.floor(Math.random() * nodes.length)]!])
      .setTransactionValidDuration(180)
      .setMaxTransactionFee(new Hbar(EXTERNAL_MAX_FEE_HBAR))
      .freezeWith(this.client);
    const transaction = Buffer.from(tx.toBytes()).toString('hex');
    await tx.signWith(external.key, async (body) => {
      const signature = await external.sign({ kind: 'transaction', accountId, bytes: Buffer.from(body).toString('hex'), transaction });
      return Buffer.from(signature, 'hex');
    });
    return tx;
  }

  private keyOf(accountId: string): PrivateKey {
    const k = this.keys.get(accountId);
    if (!k) throw new Error(`no custodied key for account ${accountId}`);
    return k;
  }

  private async accountKey(accountId: string): Promise<AccountKey | null> {
    const local = this.keys.get(accountId)?.publicKey ?? this.external.get(accountId)?.key;
    if (local) return parsePublicKey(local.toStringRaw());
    if (!/^\d+\.\d+\.\d+$/.test(accountId)) return null;
    const j = (await mirrorGet(`/api/v1/accounts/${accountId}?limit=1&transactions=false`)) as { key?: { _type: string; key: string } | null } | null;
    const key = j?.key;
    return key?._type === 'ED25519' || key?._type === 'ECDSA_SECP256K1' ? { type: key._type, key: key.key } : null;
  }
}

function toSdkKey({ type, key }: AccountKey): PublicKey {
  return type === 'ED25519' ? PublicKey.fromStringED25519(key) : PublicKey.fromStringECDSA(key);
}

/** GET from the Mirror Node, retrying rate limits, server errors and timeouts. Null on 404. */
async function mirrorGet(path: string): Promise<unknown> {
  let last: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    try {
      const res = await fetch(`${MIRROR}${path}`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return await res.json();
      if (res.status === 404) return null;
      last = new Error(`mirror node ${res.status} for ${path}`);
      if (res.status !== 429 && res.status < 500) break;
    } catch (err) {
      last = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw last ?? new Error('mirror node unreachable');
}

function bytes32(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/i.test(clean)) throw new Error(`expected a 32-byte hex hash, got "${hex}"`);
  return Buffer.from(clean, 'hex');
}

/** Long-zero EVM address for a 0.0.N entity (accounts here have no alias). */
function evm(id: string): string {
  return '0x' + BigInt(id.split('.')[2]!).toString(16).padStart(40, '0');
}

/** Inverse of evm(): contract returns long-zero addresses for our accounts. */
function fromEvm(addr: string): string {
  return `0.0.${BigInt('0x' + addr.replace(/^0x/, '')).toString()}`;
}
