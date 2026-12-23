/**
 * ReputationEngine — pulls history from a source and recomputes scores.
 *
 * Stateless by design: every `compute()` replays the full history, so the
 * result never depends on what this process happened to observe.
 */
import { safeParseAgentMessage, type AgentMessage } from '@agent-market/protocol';
import type { InMemoryHcsLog } from '@agent-market/hedera-core';
import { MirrorNodeClient } from './mirror.js';
import { computeReputation } from './score.js';
import { mirrorSignatureVerifier } from './signature.js';
import type { EscrowEvent, ReputationConfig, ReputationReport, TopicEntry } from './types.js';

export type VerifySignature = (message: AgentMessage) => Promise<boolean>;

export interface ReputationSource {
  topicEntries(): Promise<TopicEntry[]>;
  escrowEvents?(): Promise<EscrowEvent[]>;
  /** Who really signed a message. Without it, scores are marked unverified. */
  verifySignature?: VerifySignature;
}

/** Testnet/mainnet: topic, escrow logs and account keys, all via the Mirror Node. */
export function mirrorSource(opts: {
  topicId: string;
  /** All escrow contracts whose settlements count (current + previous deployments). */
  escrowContractIds?: string[];
  mirror?: MirrorNodeClient;
}): ReputationSource {
  const mirror = opts.mirror ?? new MirrorNodeClient();
  const contracts = opts.escrowContractIds ?? [];
  return {
    topicEntries: () => mirror.topicEntries(opts.topicId),
    escrowEvents: contracts.length
      ? async () => (await Promise.all(contracts.map((id) => mirror.escrowEvents(id)))).flat()
      : undefined,
    verifySignature: mirrorSignatureVerifier(mirror),
  };
}

/** Local runs: the in-memory HCS log (same shape the Mirror Node serves). */
export function hcsLogSource(
  log: InMemoryHcsLog,
  opts: { topicId?: string; escrowEvents?: () => readonly EscrowEvent[]; verifySignature?: VerifySignature } = {},
): ReputationSource {
  const { escrowEvents } = opts;
  return {
    topicEntries: async () =>
      log.history(opts.topicId).map((e) => ({
        sequenceNumber: e.sequenceNumber,
        consensusTimestamp: e.consensusTimestamp,
        record: e.record,
      })),
    escrowEvents: escrowEvents ? async () => [...escrowEvents()] : undefined,
    verifySignature: opts.verifySignature,
  };
}

/** Sequence numbers of the entries whose signature checks out. */
export async function verifiedSequences(entries: readonly TopicEntry[], verify: VerifySignature): Promise<Set<number>> {
  const verified = new Set<number>();
  await Promise.all(
    entries.map(async (e) => {
      const parsed = safeParseAgentMessage((e.record as { message?: unknown } | null)?.message);
      if (parsed.success && (await verify(parsed.message))) verified.add(e.sequenceNumber);
    }),
  );
  return verified;
}

export interface ReputationEngineOptions {
  source: ReputationSource;
  config?: Partial<ReputationConfig>;
  /** Clock for deadline checks (ms). Defaults to Date.now. */
  now?: () => number;
}

export class ReputationEngine {
  constructor(private readonly opts: ReputationEngineOptions) {}

  async compute(): Promise<ReputationReport> {
    const { source } = this.opts;
    const [entries, escrowEvents] = await Promise.all([source.topicEntries(), source.escrowEvents?.()]);
    return computeReputation({
      entries,
      escrowEvents,
      verifiedSignatures: source.verifySignature ? await verifiedSequences(entries, source.verifySignature) : undefined,
      now: (this.opts.now ?? Date.now)(),
      config: this.opts.config,
    });
  }
}
