/**
 * EscrowClient — the interface to the AgentEscrow v2 contract.
 *
 *   fund (consumer) → Held → deliver (provider) → Delivered
 *     → accept (consumer) | claim (provider, after a silent review window) → Released
 *     → dispute (consumer) → Disputed → resolve (arbiter) → Released | Refunded
 *   refund (consumer): undelivered after the deadline, or a dispute nobody resolved.
 *
 * A job is identified on-chain by (consumer, contractJobRef(jobId)).
 */
import { contractJobRef } from '@agent-market/protocol';

/** Order matters: it is the contract's enum. */
export const STATUS_NAMES = ['None', 'Held', 'Delivered', 'Released', 'Refunded', 'Disputed'] as const;
export type EscrowStatus = (typeof STATUS_NAMES)[number];

/** Contract version this client speaks (AgentEscrow.VERSION). */
export const ESCROW_VERSION = 2;

export interface EscrowJob {
  provider: string; // Hedera account id, '' when status is None
  amount: number;
  deadline: number; // unix seconds
  reviewWindow: number; // seconds
  /** End of the review (Delivered) or arbitration (Disputed) period, unix seconds. */
  actionBy: number;
  status: EscrowStatus;
  resultHash: string; // hex, '' until delivered
}

/** Which job, and who its parties are. */
export interface EscrowRef {
  jobId: string;
  consumerId: string;
  providerId: string;
}

export interface FundInput extends EscrowRef {
  amount: number;
  /** Unix seconds: delivery deadline. */
  deadline: number;
  /** Seconds the consumer has to accept or dispute after delivery. */
  reviewWindow: number;
}

export interface EscrowTxResult {
  txId: string;
  contractJobRef: string;
}

export interface EscrowClient {
  /** Contract id to put in the `offer` payload (`contractAddress`). */
  readonly escrowAddress: string;
  /** Consumer pays into escrow; funds are held. The x402 "pay" step. */
  fundJob(input: FundInput): Promise<EscrowTxResult>;
  /** Provider commits to the result hash. Starts the review window; does not pay yet. */
  deliverJob(ref: EscrowRef, resultHash: string): Promise<EscrowTxResult>;
  /** Consumer accepts the delivery; the provider is paid. */
  acceptJob(ref: EscrowRef): Promise<EscrowTxResult>;
  /** Provider collects after a silent review window. */
  claimJob(ref: EscrowRef): Promise<EscrowTxResult>;
  /** Consumer rejects the delivery. `reasonHash` is sha256 hex. */
  disputeJob(ref: EscrowRef, reasonHash: string): Promise<EscrowTxResult>;
  /** Arbiter settles a dispute. */
  resolveJob(ref: EscrowRef, payProvider: boolean): Promise<EscrowTxResult>;
  /** Consumer reclaims funds. */
  refundJob(ref: EscrowRef): Promise<EscrowTxResult>;
  /** Read job state. The provider uses it to confirm payment before working. */
  getJob(ref: Pick<EscrowRef, 'jobId' | 'consumerId'>): Promise<EscrowJob>;
}

export type EscrowEventKind = 'JobFunded' | 'JobDelivered' | 'JobReleased' | 'JobRefunded' | 'JobDisputed';

/** An AgentEscrow event. */
export interface EscrowEvent {
  kind: EscrowEventKind;
  contractJobRef: string;
  /** Hedera account ids. `consumer` is absent only on v1 `JobReleased` logs. */
  consumer?: string;
  provider?: string;
  amount: number;
  /** Mirror Node "seconds.nanos" or ISO 8601. */
  consensusTimestamp: string;
}

/** bytes32 key of a job in the contract, as 0x-hex. Same value as protocol's `contractJobRef`. */
export function jobRef(jobId: string): string {
  return contractJobRef(jobId);
}

/** Credits are whole units; anything else would be truncated or rejected on-chain. */
export function assertCredits(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`amount must be a positive whole number of credits, got ${amount}`);
  }
}
