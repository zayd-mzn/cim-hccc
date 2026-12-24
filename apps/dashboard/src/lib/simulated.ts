/**
 * Sample data for offline demos: one job in each state. It goes through the same code as
 * live data. Account ids are round numbers (0.0.1001…) and the UI shows a banner, so it
 * cannot be mistaken for the real ledger.
 */
import {
  buildAccept,
  buildConfirm,
  buildDecision,
  buildDeliver,
  buildOffer,
  buildPay,
  buildRequest,
  contractJobRef,
  sha256Hex,
  toHcsRecord,
  type AgentMessage,
} from "@agent-market/protocol";
import type { EscrowEvent, TopicEntry } from "@agent-market/reputation";
import { buildSnapshot, type Snapshot } from "./feed";

type End = "completed" | "in-review" | "disputed" | "refunded" | "in-progress";

const SEC = 1000;

export function simulatedSnapshot(now: number): Snapshot {
  const entries: TopicEntry[] = [];
  const events: EscrowEvent[] = [];
  const iso = (ms: number) => new Date(ms).toISOString();
  let jobs = 0;

  const [fast, slow] = ["0.0.2001", "0.0.2002"] as const;

  function job(consumer: string, provider: string, capability: string, price: number, start: number, deliverSecs: number, end: End) {
    jobs += 1;
    const jobId = `${jobs}0000000-0000-4000-8000-000000000000`;
    const c2p = { jobId, fromAgent: consumer, toAgent: provider };
    const p2c = { jobId, fromAgent: provider, toAgent: consumer };
    const resultHash = sha256Hex(`simulated result ${jobs}`);
    const log = (at: number, message: AgentMessage) =>
      entries.push({
        sequenceNumber: 0,
        consensusTimestamp: iso(at),
        record: toHcsRecord({ ...message, timestamp: iso(at - 900), signature: "simulated" }),
      });
    const event = (at: number, kind: EscrowEvent["kind"]) =>
      events.push({ kind, contractJobRef: contractJobRef(jobId), consumer, provider, amount: price, consensusTimestamp: iso(at) });

    log(start, buildRequest(c2p, { capability, spec: { rows: 50 } }));
    log(start + 3 * SEC, buildOffer(p2c, {
      price,
      tokenId: "0.0.1000",
      contractAddress: "0.0.1009",
      expiresAt: iso(start + 120 * SEC),
      deliverBy: iso(start + 600 * SEC),
      reviewWindow: 600,
    }));
    log(start + 5 * SEC, buildDecision({ jobId, fromAgent: consumer }, { rationale: provider === fast ? "Best record of the sellers within budget." : "Cheapest offer for this order; its record is acceptable." }));
    log(start + 6 * SEC, buildAccept(c2p, { acceptedPrice: price }));
    event(start + 9 * SEC, "JobFunded");
    log(start + 10 * SEC, buildPay(c2p, { amount: price, txId: `simulated-${jobs}`, contractJobRef: contractJobRef(jobId) }));
    if (end === "in-progress") return;
    if (end === "refunded") return event(start + 660 * SEC, "JobRefunded");

    const delivered = start + deliverSecs * SEC;
    event(delivered - SEC, "JobDelivered");
    log(delivered, buildDeliver(p2c, { resultHash, resultLocation: `agent-market://jobs/${jobId}/result` }));
    if (end === "in-review") return;

    const accepted = end === "completed";
    event(delivered + 4 * SEC, accepted ? "JobReleased" : "JobDisputed");
    log(delivered + 5 * SEC, buildConfirm(c2p, {
      resultHash,
      verdict: accepted ? "accepted" : "disputed",
      ...(accepted ? {} : { reason: "12 rows instead of 50" }),
    }));
  }

  const [alice, bob, carol] = ["0.0.1001", "0.0.1002", "0.0.1003"] as const;
  const ago = (minutes: number) => now - minutes * 60 * SEC;
  job(alice, fast, "dataset", 20, ago(95), 19, "completed");
  job(bob, fast, "dataset", 35, ago(80), 22, "completed");
  job(carol, slow, "translation", 25, ago(70), 75, "completed");
  job(alice, slow, "translation", 30, ago(55), 0, "refunded");
  job(carol, fast, "dataset", 15, ago(40), 17, "completed");
  job(bob, slow, "dataset", 40, ago(22), 90, "disputed");
  job(alice, fast, "dataset", 20, ago(4), 20, "in-review");
  job(carol, slow, "translation", 25, ago(1), 0, "in-progress");

  // Someone unknown posts a message in a provider's name. It must not count.
  const forged = { ...buildDeliver({ jobId: FORGED_JOB, fromAgent: fast, toAgent: alice }, { resultHash: "f".repeat(64), resultLocation: "forged" }), signature: "forged" };
  entries.push({ sequenceNumber: 0, consensusTimestamp: iso(ago(10)), record: toHcsRecord(forged) });

  entries.sort((a, b) => a.consensusTimestamp.localeCompare(b.consensusTimestamp));
  entries.forEach((e, i) => (e.sequenceNumber = i + 1));
  const genuine = entries.filter((e) => (e.record as { message: AgentMessage }).message.signature === "simulated");
  return buildSnapshot(entries, events, new Set(genuine.map((e) => e.sequenceNumber)), now);
}

const FORGED_JOB = "f0000000-0000-4000-8000-000000000000";
