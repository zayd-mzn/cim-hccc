import { Gauge } from "lucide-react";
import { useState } from "react";
import type { JobTrace } from "@agent-market/reputation";
import { AgentTimeline } from "../components/AgentTimeline";
import { OutcomeBadge, PageHead } from "../components/shared";
import { SIMULATED, nameOf } from "../lib/config";
import type { Snapshot } from "../lib/feed";
import { shortId } from "../lib/format";

const newestFirst = (jobs: JobTrace[]) => [...jobs].sort((a, b) => (b.steps.request?.at ?? 0) - (a.steps.request?.at ?? 0));

export function Monitor({ snapshot }: { snapshot: Snapshot }) {
  const [selected, setSelected] = useState<string | null>(null);
  const jobs = newestFirst(snapshot.report.jobs);
  const job = jobs.find((j) => j.jobId === selected) ?? jobs[0];

  return (
    <section className="view-enter pb-20">
      <PageHead
        eyebrow="AUTONOMOUS WORKFLOW"
        title="Agent activity monitor"
        text="Each job is a chain of signed messages on Hedera: request, offer, accept, pay, deliver, confirm. Its state comes from the escrow contract, not from what the agents say."
      />
      <div className="grid gap-5 lg:grid-cols-[280px_minmax(0,1fr)]">
        <aside className="h-max rounded-lg border border-cim-border bg-cim-surface p-4">
          <p className="mb-3 text-[11px] font-bold tracking-[.18em] text-cim-cyan">JOBS</p>
          {jobs.length === 0 ? (
            <p className="py-6 text-center font-mono text-xs text-cim-faint">No jobs yet</p>
          ) : (
            <div className="space-y-1">
              {jobs.map((j) => {
                const isActive = job?.jobId === j.jobId;
                return (
                  <button
                    key={j.jobId}
                    onClick={() => setSelected(j.jobId)}
                    className={`w-full rounded-md border px-3 py-2.5 text-left transition ${
                      isActive ? "border-cim-border-strong bg-cim-surface-2" : "border-transparent hover:bg-cim-surface-3"
                    }`}
                  >
                    <div className="flex items-center justify-between font-mono text-xs text-cim-text">
                      <span>{shortId(j.jobId)}</span>
                      {j.price !== undefined && <span className="text-cim-subtle">{j.price} cr</span>}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between">
                      <span className="text-[11px] text-cim-subtle">{nameOf(j.provider) ?? j.capability}</span>
                      <OutcomeBadge job={j} />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </aside>

        <div className="overflow-hidden rounded-lg border border-cim-border bg-cim-surface">
          <div className="flex h-12 items-center border-b border-cim-border px-4">
            <div className="flex gap-1.5">
              <i className="h-2 w-2 rounded-full bg-[#da665b]" />
              <i className="h-2 w-2 rounded-full bg-cim-warning" />
              <i className="h-2 w-2 rounded-full bg-[#6bbf73]" />
            </div>
            <small className="mx-auto font-mono text-[11px] text-cim-muted">
              {SIMULATED ? "sample messages, not from Hedera" : "every message below passed its hash and signature check"}
            </small>
          </div>
          <div className="p-5">
            {job ? (
              <AgentTimeline key={job.jobId} job={job} decisions={snapshot.decisions.get(job.jobId)} />
            ) : (
              <div className="grid min-h-[360px] place-items-center text-center text-cim-subtle">
                <div>
                  <Gauge size={30} className="mx-auto" />
                  <p className="my-4 text-xs">No job activity on the topic yet</p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
