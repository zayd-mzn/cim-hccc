/**
 * Inputs and outputs of the reputation engine.
 *
 * Inputs are ONLY what is on Hedera: HCS topic entries (as the Mirror Node
 * serves them) and AgentEscrow contract events. Never agent memory.
 */
import type { AgentMessage } from '@agent-market/protocol';
import type { EscrowEvent, EscrowEventKind, EscrowStatus } from '@agent-market/hedera-core';

export type { EscrowEvent, EscrowEventKind };

/** One HCS topic message: consensus metadata + the decoded (unvalidated) record. */
export interface TopicEntry {
  sequenceNumber: number;
  /** Mirror Node "seconds.nanos" or ISO 8601 (in-memory log). */
  consensusTimestamp: string;
  /** Decoded JSON; validated by the engine (may be malformed). */
  record: unknown;
}

/** A record that was not accepted into a job. */
export interface Anomaly {
  sequenceNumber: number;
  /**
   * The account that PROVABLY sent it (valid signature). Only this account is penalised.
   * Absent when nobody can be held responsible: anyone can write a message naming someone else.
   */
  agent?: string;
  /** The account the message claims to be from, proven or not. */
  claimedAgent?: string;
  jobId?: string;
  reason: string;
}

export interface JobStep {
  sequenceNumber: number;
  /** Consensus time, ms since epoch. */
  at: number;
  message: AgentMessage;
}

export type JobOutcome =
  /** The provider was paid by the escrow. Counts for the provider. */
  | 'completed'
  /** Escrow returned the funds. Counts against the provider. */
  | 'refunded'
  /** Paid, never delivered, deadline passed. Counts against the provider. */
  | 'expired'
  /** Paid, not delivered yet, deadline not reached. Not scored. */
  | 'in-progress'
  /** Delivered, waiting for the consumer's verdict. Not scored. */
  | 'in-review'
  /** Consumer disputed; the arbiter has not decided. Not scored. */
  | 'disputed'
  /** A `pay` message without matching escrow funds. Not scored. */
  | 'unfunded'
  /** Stopped before payment. Not scored. */
  | 'abandoned';

export interface JobTrace {
  jobId: string;
  consumer: string;
  provider: string;
  capability: string;
  price?: number;
  steps: Partial<Record<AgentMessage['type'], JobStep>>;
  outcome: JobOutcome;
  /** request → deliver, consensus time. */
  latencyMs?: number;
  /** When the offer had to be paid by, ms. */
  offerExpiresAt?: number;
  /** Delivery (= escrow refund) deadline, ms. */
  deadlineAt?: number;
  /** From contract events; undefined if none matched this job. */
  escrow?: Exclude<EscrowStatus, 'None'>;
  /** When the escrow was funded, ms. */
  fundedAt?: number;
}

export interface ProviderReputation {
  accountId: string;
  /** 0–100, or null while no job has been settled either way. */
  score: number | null;
  completed: number;
  refunded: number;
  expired: number;
  /** Paid jobs not settled yet: in progress, in review or disputed. */
  inProgress: number;
  abandoned: number;
  anomalies: number;
  /** Different consumers with a completed job. */
  distinctConsumers: number;
  /** Credits earned on completed jobs. */
  volume: number;
  medianLatencyMs?: number;
  p95LatencyMs?: number;
  /** Components, each 0–1. */
  reliability: number;
  speed: number;
  experience: number;
  /** Last consensus time this provider sent a handshake step (ms). */
  lastActiveAt?: number;
}

export interface ConsumerStats {
  accountId: string;
  accepted: number;
  paid: number;
  /** paid / accepted (1 when nothing accepted). */
  paymentRate: number;
  disputes: number;
  anomalies: number;
}

export interface ReputationReport {
  /** Consensus time of the newest record considered (ms), for "as of". */
  asOf?: number;
  /** False: messages may be forged, so treat scores as indicative only. */
  signaturesVerified: boolean;
  /** False: outcomes are what agents claim, not what the escrow paid. */
  settlementVerified: boolean;
  providers: ProviderReputation[];
  consumers: ConsumerStats[];
  jobs: JobTrace[];
  anomalies: Anomaly[];
}

export interface ReputationConfig {
  /** Latency that scores 0.5 on speed. */
  targetLatencyMs: number;
  /** Beta prior for reliability (pseudo-successes / pseudo-failures). */
  priorSuccess: number;
  priorFailure: number;
  /** Effective completed jobs at which experience reaches ~63%. */
  confidenceJobs: number;
  weights: { reliability: number; speed: number; experience: number };
  /** Score multiplier lost per anomaly proven against the provider. */
  anomalyPenalty: number;
}

export const DEFAULT_CONFIG: ReputationConfig = {
  targetLatencyMs: 30_000,
  priorSuccess: 1,
  priorFailure: 1,
  confidenceJobs: 5,
  weights: { reliability: 0.6, speed: 0.25, experience: 0.15 },
  anomalyPenalty: 0.15,
};
