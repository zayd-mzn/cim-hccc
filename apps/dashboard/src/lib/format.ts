import type { JobOutcome, JobTrace } from "@agent-market/reputation";

/** "2026-11-12 22:22:45" (UTC). */
export const utc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
export const shortId = (id: string) => (id.length > 9 ? `${id.slice(0, 8)}…` : id);

const tone = {
  good: "text-cim-success bg-cim-success/10 border-cim-success/30",
  wait: "text-cim-warning bg-cim-warning/10 border-cim-warning/30",
  bad: "text-cim-danger bg-cim-danger/10 border-cim-danger/30",
  none: "text-cim-subtle border-cim-border",
};

type OutcomeText = { label: string; className: string; money: string };

const OUTCOME: Record<JobOutcome, OutcomeText> = {
  completed: { label: "paid out", className: tone.good, money: "The escrow released the credits to the provider." },
  "in-progress": { label: "in escrow", className: tone.wait, money: "Credits are locked in escrow until the provider delivers." },
  "in-review": { label: "in review", className: tone.wait, money: "Delivered. The consumer can accept or dispute before the provider is paid." },
  disputed: { label: "disputed", className: tone.bad, money: "The consumer rejected the delivery. Credits are frozen until the arbiter decides." },
  refunded: { label: "refunded", className: tone.bad, money: "The escrow returned the credits to the consumer." },
  expired: { label: "overdue", className: tone.bad, money: "Nothing was delivered in time. The consumer can take the credits back." },
  unfunded: { label: "not funded", className: tone.none, money: "A payment was announced, but the escrow never received the credits." },
  abandoned: { label: "not paid", className: tone.none, money: "The agents stopped before any payment." },
};

/** An unpaid job with a message this recent is still being agreed on. */
const NEGOTIATING_MS = 2 * 60_000;
const NEGOTIATING: OutcomeText = { label: "agreeing", className: tone.wait, money: "Nothing is paid yet. The agents are agreeing on the terms." };

/** How a job outcome is shown, and what it means for the money. */
export function outcomeOf(job: JobTrace, now = Date.now()): OutcomeText {
  const last = Math.max(0, ...Object.values(job.steps).map((s) => s.at));
  return job.outcome === "abandoned" && now - last < NEGOTIATING_MS ? NEGOTIATING : OUTCOME[job.outcome];
}
