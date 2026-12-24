/**
 * Rebuild jobs from the raw HCS topic.
 *
 * Every record must pass: schema, content hash, signature, handshake order, the right
 * sender/recipient for its step, and consistency with earlier steps. A record that fails
 * is NOT applied and becomes an anomaly.
 *
 * An anomaly is held against an account only when the signature proves that account sent
 * it. The topic is open, so anyone can post a message that merely names someone else.
 */
import {
  HANDSHAKE_ORDER,
  HcsRecordSchema,
  PROTOCOL_VERSION,
  SENDER_ROLE,
  contractJobRef,
  hasValidContentHash,
  isDecisionRecord,
  safeParseAgentMessage,
  type AgentMessage,
} from '@agent-market/protocol';
import type { Anomaly, JobTrace, TopicEntry } from './types.js';

const STEPS = [...HANDSHAKE_ORDER, 'confirm'] as const;
/** A message or payment sent just in time may reach consensus a little late. */
export const CONSENSUS_GRACE_MS = 60_000;

/** Mirror Node "seconds.nanos" or ISO 8601 → ms since epoch. */
export function toMillis(ts: string): number {
  if (/^\d+(\.\d+)?$/.test(ts)) {
    const [secs, nanos = '0'] = ts.split('.');
    return Number(secs) * 1000 + Math.floor(Number(nanos.padEnd(9, '0').slice(0, 9)) / 1e6);
  }
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) throw new Error(`bad timestamp: ${ts}`);
  return ms;
}

export interface ReconstructOptions {
  /**
   * Sequence numbers whose signature was checked and is valid. When given, every other
   * record is rejected. When omitted, senders are taken at their word and never blamed.
   */
  verifiedSignatures?: ReadonlySet<number>;
}

export interface Reconstruction {
  jobs: Map<string, JobTrace>;
  anomalies: Anomaly[];
  asOf?: number;
}

export function reconstructJobs(entries: readonly TopicEntry[], opts: ReconstructOptions = {}): Reconstruction {
  const jobs = new Map<string, JobTrace>();
  const anomalies: Anomaly[] = [];
  let asOf: number | undefined;

  const ordered = [...entries].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
  for (const entry of ordered) {
    const at = toMillis(entry.consensusTimestamp);
    asOf = Math.max(asOf ?? at, at);
    const seq = entry.sequenceNumber;

    const rec = HcsRecordSchema.safeParse(entry.record);
    if (!rec.success) {
      anomalies.push({ sequenceNumber: seq, reason: 'not an HcsRecord' });
      continue;
    }
    if ((rec.data.v ?? 1) > PROTOCOL_VERSION) {
      anomalies.push({ sequenceNumber: seq, reason: `unsupported protocol version ${rec.data.v}` });
      continue;
    }
    const signed = opts.verifiedSignatures?.has(seq) ?? false;
    const { fromAgent, jobId } = rec.data.message;
    const flag = (reason: string) =>
      anomalies.push({ sequenceNumber: seq, ...(signed ? { agent: fromAgent } : {}), claimedAgent: fromAgent, jobId, reason });

    const parsed = safeParseAgentMessage(rec.data.message);
    if (!parsed.success) {
      flag('invalid payload for message type');
      continue;
    }
    const message = parsed.message;
    if (!hasValidContentHash({ message, contentHash: rec.data.contentHash })) {
      flag('content hash does not match message');
      continue;
    }
    if (opts.verifiedSignatures && !signed) {
      flag('signature does not verify against the claimed sender');
      continue;
    }
    if (message.type === 'decision' || isDecisionRecord(message)) continue;

    const job = jobs.get(message.jobId);
    if (!job) {
      if (message.type !== 'request') {
        flag(`${message.type} without a prior request`);
        continue;
      }
      const m = message as AgentMessage<'request'>;
      jobs.set(m.jobId, {
        jobId: m.jobId,
        consumer: m.fromAgent,
        provider: m.toAgent,
        capability: m.payload.capability,
        steps: { request: { sequenceNumber: seq, at, message: m } },
        outcome: 'abandoned',
      });
      continue;
    }

    const expected = STEPS[Object.keys(job.steps).length];
    if (message.type !== expected) {
      flag(expected ? `out of order: got ${message.type}, expected ${expected}` : `extra ${message.type} after the job was closed`);
      continue;
    }
    const role = SENDER_ROLE[message.type];
    const [from, to] = role === 'consumer' ? [job.consumer, job.provider] : [job.provider, job.consumer];
    if (message.fromAgent !== from || message.toAgent !== to) {
      flag(`${message.type} must go ${role} → counterpart`);
      continue;
    }
    const inconsistency = checkConsistency(job, message, at);
    if (inconsistency) {
      flag(inconsistency);
      continue;
    }

    job.steps[message.type] = { sequenceNumber: seq, at, message };
    if (message.type === 'offer') {
      const offer = (message as AgentMessage<'offer'>).payload;
      job.price = offer.price;
      job.offerExpiresAt = Date.parse(offer.expiresAt);
      job.deadlineAt = Date.parse(offer.deliverBy ?? offer.expiresAt);
    }
  }

  return { jobs, anomalies, asOf };
}

function checkConsistency(job: JobTrace, message: AgentMessage, at: number): string | null {
  switch (message.type) {
    case 'accept': {
      if (at > (job.offerExpiresAt ?? Infinity) + CONSENSUS_GRACE_MS) return 'accepted after the offer expired';
      const accepted = (message as AgentMessage<'accept'>).payload.acceptedPrice;
      return accepted === job.price ? null : `accepted ${accepted} but offer was ${job.price}`;
    }
    case 'pay': {
      const pay = (message as AgentMessage<'pay'>).payload;
      if (pay.contractJobRef !== contractJobRef(job.jobId)) return 'pay references a different escrow slot';
      return pay.amount >= (job.price ?? Infinity) ? null : `paid ${pay.amount} < price ${job.price}`;
    }
    case 'confirm': {
      const delivered = (job.steps.deliver?.message as AgentMessage<'deliver'> | undefined)?.payload.resultHash;
      return (message as AgentMessage<'confirm'>).payload.resultHash === delivered ? null : 'confirm names a different result hash';
    }
    default:
      return null;
  }
}
