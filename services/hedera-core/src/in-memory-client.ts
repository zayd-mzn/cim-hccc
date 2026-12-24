/**
 * In-memory HederaClient: runs the full marketplace loop with no network or keys.
 *
 *   - HCS: append-only log with monotonic sequence numbers + timestamps.
 *   - HTS: whole-credit balances that actually move on transfer.
 *   - Signing: a keyed hash, so verifyMessage is a genuine check (not real ECDSA).
 */
import {
  canonicalize,
  contentHash,
  parsePublicKey,
  sha256Hex,
  toHcsRecord,
  unsignedMessage,
  verifyBytes,
  verifyWithKey,
  type AgentMessage,
} from '@agent-market/protocol';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type {
  ExternalSigner,
  HederaAccount,
  HederaClient,
  HcsSubmitResult,
  TokenTransferResult,
} from './client.js';
import { assertCredits } from './escrow.js';
import { InMemoryHcsLog } from './hcs-log.js';

interface StubAccount extends HederaAccount {
  /** Fake private key material — never leaves the stub. */
  secret: string;
}

interface ExternalAccount extends HederaAccount {
  sign?: ExternalSigner;
}

export interface InMemoryHederaClientOptions {
  /** Shared log instance so a mirror-node reader can observe the same topic. */
  hcsLog?: InMemoryHcsLog;
  /** Starting balance granted to every new account (credits). Default 0. */
  initialBalance?: number;
}

let counter = 0;
function nextId(prefix: number): string {
  counter += 1;
  return `0.0.${prefix}${counter}`;
}

export class InMemoryHederaClient implements HederaClient {
  readonly hcsLog: InMemoryHcsLog;
  private readonly accounts = new Map<string, StubAccount>();
  private readonly external = new Map<string, ExternalAccount>();
  private readonly balances = new Map<string, number>();
  private readonly initialBalance: number;
  private tokenId: string | null = null;

  constructor(options: InMemoryHederaClientOptions = {}) {
    this.hcsLog = options.hcsLog ?? new InMemoryHcsLog();
    this.initialBalance = options.initialBalance ?? 0;
  }

  async createToken(name = 'credits', symbol = 'CRED'): Promise<{ tokenId: string }> {
    void name;
    void symbol;
    this.tokenId = nextId(7);
    return { tokenId: this.tokenId };
  }

  async createTopic(memo = 'agent-market-audit'): Promise<{ topicId: string }> {
    return { topicId: this.hcsLog.ensureTopic(memo) };
  }

  async createAccount(label = 'agent', ownKey?: string): Promise<HederaAccount> {
    const accountId = nextId(4);
    if (ownKey) {
      const { key } = parsePublicKey(ownKey);
      this.external.set(accountId, { accountId, publicKey: key });
      this.balances.set(accountId, this.initialBalance);
      return { accountId, publicKey: key };
    }
    const secret = sha256Hex(`${accountId}:${label}:${Math.random()}`);
    const publicKey = sha256Hex(`pub:${secret}`);
    this.accounts.set(accountId, { accountId, publicKey, secret });
    this.balances.set(accountId, this.initialBalance);
    return { accountId, publicKey };
  }

  attachSigner(accountId: string, publicKey: string, sign: ExternalSigner): void {
    this.external.set(accountId, { accountId, publicKey: parsePublicKey(publicKey).key, sign });
  }

  /**
   * Get an account's consent to a simulated contract call. Accounts created here consent
   * implicitly; one that holds its own key must really sign, as it would on Hedera.
   */
  async authorize(accountId: string, call: Record<string, unknown>): Promise<void> {
    const account = this.external.get(accountId);
    if (!account) return;
    const bytes = utf8ToBytes(canonicalize({ simulated: true, payer: accountId, ...call }));
    const hex = bytesToHex(bytes);
    const signature = await mustSign(account)({ kind: 'transaction', accountId, bytes: hex, transaction: hex });
    if (!verifyBytes(bytes, signature, parsePublicKey(account.publicKey))) throw new Error(`INVALID_SIGNATURE for ${accountId}`);
  }

  async transferToken(from: string, to: string, amount: number): Promise<TokenTransferResult> {
    assertCredits(amount);
    const fromBal = this.balances.get(from) ?? 0;
    if (fromBal < amount) {
      throw new Error(`insufficient balance: ${from} has ${fromBal}, needs ${amount}`);
    }
    this.balances.set(from, fromBal - amount);
    this.balances.set(to, (this.balances.get(to) ?? 0) + amount);
    return {
      txId: `tx-${sha256Hex(`${from}:${to}:${amount}:${Date.now()}:${Math.random()}`).slice(0, 16)}`,
      tokenId: this.tokenId ?? 'unset',
      from,
      to,
      amount,
    };
  }

  async submitHcsMessage(topicId: string, message: AgentMessage): Promise<HcsSubmitResult> {
    // Ensure the message is signed (sign if the caller left it blank).
    const signed =
      message.signature && message.signature.length > 0
        ? message
        : { ...message, signature: await this.signMessage(message.fromAgent, message) };
    const record = toHcsRecord(signed);
    const entry = this.hcsLog.append(topicId, record);
    return {
      topicId,
      consensusTimestamp: entry.consensusTimestamp,
      sequenceNumber: entry.sequenceNumber,
      record,
    };
  }

  async signMessage(accountId: string, message: AgentMessage): Promise<string> {
    const external = this.external.get(accountId);
    if (external) return mustSign(external)({ kind: 'message', accountId, bytes: contentHash(message), message });
    const account = this.accounts.get(accountId);
    if (!account) throw new Error(`unknown account: ${accountId}`);
    return sha256Hex(`${canonicalize(unsignedMessage(message))}::${account.secret}`);
  }

  async verifyMessage(message: AgentMessage): Promise<boolean> {
    const external = this.external.get(message.fromAgent);
    if (external) return verifyWithKey(message, parsePublicKey(external.publicKey));
    const account = this.accounts.get(message.fromAgent);
    if (!account) return false;
    const expected = sha256Hex(`${canonicalize(unsignedMessage(message))}::${account.secret}`);
    return expected === message.signature;
  }

  async balanceOf(accountId: string): Promise<number> {
    return this.balances.get(accountId) ?? 0;
  }

  async grantCredits(accountId: string, amount: number): Promise<void> {
    this.grant(accountId, amount);
  }

  /** Synchronous mint, for tests and demos. */
  grant(accountId: string, amount: number): void {
    assertCredits(amount);
    this.balances.set(accountId, (this.balances.get(accountId) ?? 0) + amount);
  }
}

function mustSign(account: ExternalAccount): ExternalSigner {
  if (!account.sign) throw new Error(`account ${account.accountId} holds its own key and has no signer attached`);
  return account.sign;
}
