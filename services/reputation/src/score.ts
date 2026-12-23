/**
 * Reputation scoring — a pure function of on-chain history.
 *
 *   score = 100 × (wR·reliability + wS·speed + wE·experience) × (1 − penalty·anomalies)
 *
 *   reliability = (completed + a) / (completed + failed + a + b)   Beta-prior success rate;
 *                 failed = refunded + expired
 *   speed       = 1 / (1 + medianLatency / target)                  1 = instant, 0.5 at target
 *   experience  = 1 − e^(−effective / confidenceJobs)               grows with track record
 *   effective   = Σ over consumers of √(completed jobs with that consumer)
 *
 * The square root makes repeat business count less each time, so trading with yourself is
 * a slow way to look experienced. It raises the cost of Sybil accounts; it does not stop them.
 *
 * With escrow events, only jobs the contract actually paid out count as completed.
 *
 * Deterministic: same topic + events + `now` ⇒ same scores, so anyone can
 * replay and audit them from the Mirror Node.
 */
import { contractJobRef, type AgentMessage } from '@agent-market/protocol';
import { CONSENSUS_GRACE_MS, reconstructJobs, toMillis, type ReconstructOptions } from './jobs.js';
import {
  DEFAULT_CONFIG,
  type ConsumerStats,
  type EscrowEvent,
  type JobOutcome,
  type JobTrace,
  type ProviderReputation,
  type ReputationConfig,
  type ReputationReport,
  type TopicEntry,
} from './types.js';

export interface ComputeInput extends ReconstructOptions {
  entries: readonly TopicEntry[];
  /** AgentEscrow events. Without them, outcomes are what the agents claim on HCS. */
  escrowEvents?: readonly EscrowEvent[];
  /** "Current time" in ms for deadline checks. Defaults to the newest record's time. */
  now?: number;
  config?: Partial<ReputationConfig>;
}

export function computeReputation(input: ComputeInput): ReputationReport {
  const config: ReputationConfig = { ...DEFAULT_CONFIG, ...input.config };
  const { jobs, anomalies, asOf } = reconstructJobs(input.entries, input);
  const now = input.now ?? asOf ?? 0;

  if (input.escrowEvents) applyEscrowEvents(jobs, input.escrowEvents);
  for (const job of jobs.values()) {
    job.outcome = input.escrowEvents ? settledOutcome(job, now) : claimedOutcome(job, now);
    const { request, deliver } = job.steps;
    if (request && deliver) job.latencyMs = deliver.at - request.at;
  }

  const providerIds = new Set<string>();
  const consumerIds = new Set<string>();
  for (const job of jobs.values()) {
    providerIds.add(job.provider);
    consumerIds.add(job.consumer);
  }
  const anomaliesBy = new Map<string, number>();
  for (const a of anomalies) if (a.agent) anomaliesBy.set(a.agent, (anomaliesBy.get(a.agent) ?? 0) + 1);

  const allJobs = [...jobs.values()];
  const providers = [...providerIds]
    .map((id) => scoreProvider(id, allJobs.filter((j) => j.provider === id), anomaliesBy.get(id) ?? 0, config))
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.completed - a.completed || a.accountId.localeCompare(b.accountId));

  const consumers: ConsumerStats[] = [...consumerIds].sort().map((id) => {
    const mine = allJobs.filter((j) => j.consumer === id);
    const accepted = mine.filter((j) => j.steps.accept).length;
    const paid = mine.filter((j) => j.steps.pay).length;
    const disputes = mine.filter((j) => (j.steps.confirm?.message as AgentMessage<'confirm'> | undefined)?.payload.verdict === 'disputed').length;
    return { accountId: id, accepted, paid, paymentRate: accepted ? paid / accepted : 1, disputes, anomalies: anomaliesBy.get(id) ?? 0 };
  });

  return {
    asOf,
    signaturesVerified: input.verifiedSignatures !== undefined,
    settlementVerified: input.escrowEvents !== undefined,
    providers,
    consumers,
    jobs: allJobs,
    anomalies,
  };
}

const STATUS_AFTER = {
  JobFunded: 'Held',
  JobDelivered: 'Delivered',
  JobReleased: 'Released',
  JobRefunded: 'Refunded',
  JobDisputed: 'Disputed',
} as const;

function applyEscrowEvents(jobs: Map<string, JobTrace>, events: readonly EscrowEvent[]): void {
  const byRef = new Map<string, JobTrace>();
  for (const job of jobs.values()) byRef.set(contractJobRef(job.jobId), job);
  const ordered = [...events].sort((a, b) => toMillis(a.consensusTimestamp) - toMillis(b.consensusTimestamp));
  for (const ev of ordered) {
    const job = byRef.get(ev.contractJobRef.toLowerCase());
    // Anyone can fund their own slot under the same jobId; only this job's parties count.
    if (!job || (ev.consumer ?? job.consumer) !== job.consumer || (ev.provider ?? job.provider) !== job.provider) continue;
    if (job.price === undefined || ev.amount < job.price) continue;
    // Terminal states and later steps must build on a funding we saw.
    if (ev.kind !== 'JobFunded' && !job.escrow) continue;
    job.escrow = STATUS_AFTER[ev.kind];
    if (ev.kind === 'JobFunded') job.fundedAt = toMillis(ev.consensusTimestamp);
  }
}

/** What happened to the money, according to the contract. */
function settledOutcome(job: JobTrace, now: number): JobOutcome {
  // Funding after the offer expired could leave the provider seconds to deliver. A failure
  // set up that way says nothing about the provider.
  const fundedLate = (job.fundedAt ?? 0) > (job.offerExpiresAt ?? Infinity) + CONSENSUS_GRACE_MS;
  switch (job.escrow) {
    case 'Released':
      return 'completed';
    case 'Refunded':
      return fundedLate ? 'abandoned' : 'refunded';
    case 'Disputed':
      return 'disputed';
    case 'Delivered':
      return 'in-review';
    case 'Held':
      if (now <= (job.deadlineAt ?? Infinity)) return 'in-progress';
      return fundedLate ? 'abandoned' : 'expired';
    default:
      return job.steps.pay ? 'unfunded' : 'abandoned';
  }
}

/** What the agents say happened. Only for sources without escrow events. */
function claimedOutcome(job: JobTrace, now: number): JobOutcome {
  const { pay, deliver, confirm } = job.steps;
  if ((confirm?.message as AgentMessage<'confirm'> | undefined)?.payload.verdict === 'disputed') return 'disputed';
  if (deliver) return 'completed';
  if (pay) return now > (job.deadlineAt ?? Infinity) ? 'expired' : 'in-progress';
  return 'abandoned';
}

function scoreProvider(
  accountId: string,
  jobs: JobTrace[],
  anomalies: number,
  c: ReputationConfig,
): ProviderReputation {
  const count = (o: JobTrace['outcome']) => jobs.filter((j) => j.outcome === o).length;
  const completedJobs = jobs.filter((j) => j.outcome === 'completed');
  const completed = completedJobs.length;
  const refunded = count('refunded');
  const expired = count('expired');
  const failed = refunded + expired;

  const perConsumer = new Map<string, number>();
  for (const j of completedJobs) perConsumer.set(j.consumer, (perConsumer.get(j.consumer) ?? 0) + 1);
  const effective = [...perConsumer.values()].reduce((sum, n) => sum + Math.sqrt(n), 0);

  const latencies = completedJobs
    .map((j) => j.latencyMs)
    .filter((ms): ms is number => ms !== undefined)
    .sort((a, b) => a - b);
  const medianLatencyMs = percentile(latencies, 0.5);
  const p95LatencyMs = percentile(latencies, 0.95);

  const reliability = (completed + c.priorSuccess) / (completed + failed + c.priorSuccess + c.priorFailure);
  const speed = medianLatencyMs === undefined ? 0.5 : 1 / (1 + medianLatencyMs / c.targetLatencyMs);
  const experience = 1 - Math.exp(-effective / c.confidenceJobs);

  const w = c.weights;
  const raw = (w.reliability * reliability + w.speed * speed + w.experience * experience) / (w.reliability + w.speed + w.experience);
  const penalty = Math.max(0, 1 - c.anomalyPenalty * anomalies);

  const volume = completedJobs.reduce((sum, j) => sum + (j.price ?? 0), 0);
  const lastActiveAt = jobs
    .flatMap((j) => [j.steps.offer?.at, j.steps.deliver?.at])
    .filter((t): t is number => t !== undefined)
    .reduce<number | undefined>((max, t) => (max === undefined || t > max ? t : max), undefined);

  return {
    accountId,
    score: completed + failed === 0 ? null : Math.round(100 * raw * penalty),
    completed,
    refunded,
    expired,
    inProgress: count('in-progress') + count('in-review') + count('disputed'),
    abandoned: count('abandoned'),
    anomalies,
    distinctConsumers: perConsumer.size,
    volume,
    medianLatencyMs,
    p95LatencyMs,
    reliability: round3(reliability),
    speed: round3(speed),
    experience: round3(experience),
    lastActiveAt,
  };
}

function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
