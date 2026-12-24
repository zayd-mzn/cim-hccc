/**
 * The dashboard's only data source: the public Mirror Node, read with the same code the
 * reputation CLI uses. The dashboard is a viewer, not an authority: it recomputes every
 * hash, signature, job and score in the browser.
 */
import {
  MirrorNodeClient,
  TopicReader,
  computeReputation,
  mirrorSignatureVerifier,
  toMillis,
  verifiedSequences,
  type EscrowEvent,
  type ReputationReport,
  type TopicEntry,
} from "@agent-market/reputation";

/** One topic message, accepted or not. */
export interface AuditRow {
  sequenceNumber: number;
  at: number;
  type: string;
  jobId: string;
  from: string;
  to: string;
  /** Why the message was not accepted into a job; undefined if it was. */
  problem?: string;
}

/** Why an agent decided something, in its own words. */
export interface Decision {
  sequenceNumber: number;
  from: string;
  text: string;
}

export interface Snapshot {
  rows: AuditRow[];
  /** Signed reasons per job, from the job's own buyer or seller only. */
  decisions: Map<string, Decision[]>;
  report: ReputationReport;
}

/** Pure: everything on screen, from raw chain data. */
export function buildSnapshot(
  entries: TopicEntry[],
  escrowEvents: EscrowEvent[],
  verified: ReadonlySet<number>,
  now: number,
): Snapshot {
  const report = computeReputation({ entries, escrowEvents, verifiedSignatures: verified, now });
  const problems = new Map(report.anomalies.map((a) => [a.sequenceNumber, a.reason]));
  const rationales = new Map<number, string>();
  const rows = entries.map((e) => {
    const m = ((e.record as { message?: unknown } | null)?.message ?? {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === "string" ? v : "—");
    const rationale = (m.payload as { rationale?: unknown } | null | undefined)?.rationale;
    if (typeof rationale === "string") rationales.set(e.sequenceNumber, rationale.slice(0, 600));
    return {
      sequenceNumber: e.sequenceNumber,
      at: toMillis(e.consensusTimestamp),
      type: text(m.type),
      jobId: text(m.jobId),
      from: text(m.fromAgent),
      to: text(m.toAgent),
      problem: problems.get(e.sequenceNumber),
    };
  });

  const jobs = new Map(report.jobs.map((j) => [j.jobId, j]));
  const decisions = new Map<string, Decision[]>();
  for (const row of rows) {
    const job = jobs.get(row.jobId);
    if (row.type !== "decision" || row.problem || !job || !verified.has(row.sequenceNumber)) continue;
    if (row.from !== job.consumer && row.from !== job.provider) continue;
    const text = rationales.get(row.sequenceNumber);
    if (text) decisions.set(row.jobId, [...(decisions.get(row.jobId) ?? []), { sequenceNumber: row.sequenceNumber, from: row.from, text }]);
  }
  return { rows, report, decisions };
}

/** Follows the topic. Keeps what it has read, so each poll only fetches what is new. */
export class MarketFeed {
  private readonly reader: TopicReader;
  private readonly verify: ReturnType<typeof mirrorSignatureVerifier>;
  private readonly entries: TopicEntry[] = [];
  private readonly verified = new Set<number>();
  /** Read from the topic, signature not checked yet (kept if a key lookup fails). */
  private unchecked: TopicEntry[] = [];

  constructor(
    private readonly mirror: MirrorNodeClient,
    topicId: string,
    private readonly escrowContractIds: string[],
  ) {
    this.reader = new TopicReader(mirror, topicId);
    this.verify = mirrorSignatureVerifier(mirror);
  }

  async poll(now = Date.now()): Promise<Snapshot> {
    this.unchecked.push(...(await this.reader.poll()));
    const [verified, events] = await Promise.all([
      verifiedSequences(this.unchecked, this.verify),
      Promise.all(this.escrowContractIds.map((id) => this.mirror.escrowEvents(id))),
    ]);
    for (const seq of verified) this.verified.add(seq);
    this.entries.push(...this.unchecked);
    this.unchecked = [];
    return buildSnapshot([...this.entries], events.flat(), this.verified, now);
  }
}
