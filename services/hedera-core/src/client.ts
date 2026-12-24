/**
 * HederaClient — the ONE interface everything uses to touch Hedera.
 *
 * Implementations: SdkHederaClient (testnet) and InMemoryHederaClient (offline).
 * Nothing outside this package and contracts/scripts may import the Hedera SDK.
 */
import type { AgentMessage, HcsRecord } from '@agent-market/protocol';

/** A Hedera account used by an agent. */
export interface HederaAccount {
  /** Hedera account id, e.g. "0.0.12345". */
  accountId: string;
  /** Public key (hex or DER). Used by verifiers to check signatures. */
  publicKey: string;
}

/** Result of submitting a message to an HCS topic. */
export interface HcsSubmitResult {
  topicId: string;
  /** Hedera consensus timestamp — the AUTHORITATIVE order/time (PROTOCOL.md). */
  consensusTimestamp: string;
  /** Monotonic sequence number assigned by consensus. */
  sequenceNumber: number;
  /** The record as written (message + contentHash). */
  record: HcsRecord;
}

/** Result of an HTS token transfer. */
export interface TokenTransferResult {
  txId: string;
  tokenId: string;
  from: string;
  to: string;
  amount: number;
}

/** Something an agent that holds its own key is asked to sign. */
export type SigningRequest = {
  accountId: string;
  /** What to sign, hex: the content hash of the message, or the body of the transaction. */
  bytes: string;
} & (
  | { kind: 'message'; message: AgentMessage }
  /** The full transaction, hex, so the signer can inspect it instead of trusting us. */
  | { kind: 'transaction'; transaction: string }
);

/** Returns the signature, hex. */
export type ExternalSigner = (request: SigningRequest) => Promise<string>;

export interface HederaClient {
  /** Create the HTS "credits" token. Called once at setup. Returns tokenId. */
  createToken(name?: string, symbol?: string): Promise<{ tokenId: string }>;

  /** Create the HCS audit topic. Called once at setup. Returns topicId. */
  createTopic(memo?: string): Promise<{ topicId: string }>;

  /**
   * Create a Hedera account for an agent. With `publicKey` (raw hex) the account belongs to
   * whoever holds the matching private key, and needs `attachSigner` before it can act.
   * Without it, this client generates the key and signs for the account itself.
   */
  createAccount(label?: string, publicKey?: string): Promise<HederaAccount>;

  /** Act for an account whose key is held elsewhere: everything it does goes through `sign`. */
  attachSigner(accountId: string, publicKey: string, sign: ExternalSigner): void;

  /**
   * Give an account starting credits: minted in memory, sent from the token
   * treasury (the operator) on a real network.
   */
  grantCredits(accountId: string, amount: number): Promise<void>;

  /** Transfer `amount` of the credits token from one account to another. */
  transferToken(from: string, to: string, amount: number): Promise<TokenTransferResult>;

  /**
   * Sign + hash a protocol message and write it to the HCS topic.
   * The wrapper is responsible for signing `message` with `fromAgent`'s key and
   * wrapping it into an HcsRecord before submission.
   */
  submitHcsMessage(topicId: string, message: AgentMessage): Promise<HcsSubmitResult>;

  /**
   * Sign a message with the given account's key, returning the signature only.
   * Uses the custodied key, or the account's attached signer.
   */
  signMessage(accountId: string, message: AgentMessage): Promise<string>;

  /** Verify a message's signature against the sender's account public key. */
  verifyMessage(message: AgentMessage): Promise<boolean>;

  /** Current credits-token balance of an account. */
  balanceOf(accountId: string): Promise<number>;
}
