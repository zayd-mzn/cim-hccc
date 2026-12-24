import { Award } from "lucide-react";
import { Account, Empty, PageHead } from "../components/shared";
import type { Snapshot } from "../lib/feed";

export function Reputation({ snapshot: { report } }: { snapshot: Snapshot }) {
  return (
    <section className="view-enter pb-20">
      <PageHead
        eyebrow="BEHAVIOUR-DERIVED TRUST"
        title="Provider reputation"
        text="Computed in your browser from signed messages and escrow payouts. A job counts only if the contract really paid it, so nobody can talk their score up, or yours down."
      />

      {report.providers.length === 0 ? (
        <Empty>No provider has made an offer on this topic yet.</Empty>
      ) : (
        <div className="space-y-4">
          {report.providers.map((p) => (
            <div key={p.accountId} className="rounded-lg border border-cim-border bg-cim-surface p-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-4">
                  <div className="grid h-14 w-14 place-items-center rounded-full border border-cim-cyan/35 bg-cim-surface-2 text-cim-cyan">
                    <Award size={26} />
                  </div>
                  <div>
                    <p className="font-mono text-sm font-semibold text-cim-text"><Account id={p.accountId} /></p>
                    <p className="font-mono text-[11px] text-cim-subtle">
                      {p.completed} completed · {p.refunded} refunded · {p.expired} overdue · {p.inProgress} open · {p.anomalies} proven anomalies
                    </p>
                  </div>
                </div>
                <div className="text-right">
                  {p.score === null ? (
                    <span className="text-sm text-cim-muted">Unrated: no settled job yet</span>
                  ) : (
                    <>
                      <strong className="font-mono text-4xl tabular-nums text-cim-cyan">{p.score}</strong>
                      <span className="text-xs text-cim-subtle"> / 100</span>
                    </>
                  )}
                </div>
              </div>

              {p.score !== null && <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-2 border-t border-cim-border/60 pt-4 font-mono text-[11px] sm:grid-cols-4">
                <Bar label="Reliability" value={p.reliability} />
                <Bar label="Speed" value={p.speed} />
                <Bar label="Experience" value={p.experience} />
                <div>
                  <span className="text-cim-faint">Volume: </span>
                  <span className="text-cim-text">{p.volume} credits, {p.distinctConsumers} {p.distinctConsumers === 1 ? "consumer" : "consumers"}</span>
                  {p.medianLatencyMs !== undefined && (
                    <div className="mt-1"><span className="text-cim-faint">Median latency: </span><span className="text-cim-text">{(p.medianLatencyMs / 1000).toFixed(1)}s</span></div>
                  )}
                </div>
              </div>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function Bar({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <div className="flex justify-between">
        <span className="text-cim-faint">{label}</span>
        <span className="text-cim-text">{(value * 100).toFixed(0)}%</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-cim-surface-2">
        <div className="h-full rounded-full bg-gradient-to-r from-cim-blue to-cim-violet" style={{ width: `${Math.round(value * 100)}%` }} />
      </div>
    </div>
  );
}
