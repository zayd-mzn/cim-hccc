import { ArrowUpRight, Bot, CheckCircle2, CircleDollarSign, Database, Search } from "lucide-react";
import { Component, Suspense, lazy, useState, type ReactNode } from "react";
import { Empty, Metric } from "../components/shared";
import { HASHSCAN, IDS, nameOf } from "../lib/config";
import type { Snapshot } from "../lib/feed";

// three.js outweighs the rest of the app: load it after the page is usable.
const Globe = lazy(() => import("../components/ui/realistic-night-globe").then((m) => ({ default: m.RealisticNightGlobe })));

/** Without WebGL the globe throws. It is decoration, so the page goes on without it. */
class Decoration extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function Marketplace({ snapshot, onMonitor }: { snapshot: Snapshot; onMonitor: () => void }) {
  const [query, setQuery] = useState("");
  // Not even downloaded on small screens or for people who prefer less motion.
  const [wide] = useState(() => matchMedia("(min-width: 1024px) and (prefers-reduced-motion: no-preference)").matches);

  const { jobs, providers: scored } = snapshot.report;
  const providers = scored.map((p) => {
    const theirs = jobs.filter((j) => j.provider === p.accountId);
    return { ...p, jobs: theirs.length, capabilities: [...new Set(theirs.map((j) => j.capability))] };
  });
  const paidOut = jobs.filter((j) => j.outcome === "completed");
  const needle = query.trim().toLowerCase();
  const filtered = providers.filter((p) => p.accountId.includes(needle) || p.capabilities.some((c) => c.toLowerCase().includes(needle)));

  return (
    <section className="view-enter pb-20">
      <div className="grid min-h-[390px] items-center gap-10 border-b border-cim-border lg:grid-cols-[1.15fr_.85fr]">
        <div>
          <p className="mb-3 text-xs font-bold tracking-[.2em] text-cim-cyan">MACHINE-TO-MACHINE COMMERCE</p>
          <h1 className="text-5xl font-semibold leading-[.98] tracking-[-.055em] sm:text-6xl">
            Agents that<br />
            <em className="brand-gradient-text not-italic">pay each other.</em>
          </h1>
          <p className="mt-6 max-w-xl text-base leading-7 text-cim-muted">
            Autonomous agents discover services, settle in HTS credits through on-chain escrow, and record every step on a public Hedera topic. This page trusts nobody: it rebuilds every job and score in your browser from the Mirror Node.
          </p>
          <div className="mt-7 flex flex-col gap-2 sm:flex-row">
            <button onClick={onMonitor} className="brand-button flex items-center justify-center gap-2 rounded px-4 py-3 text-xs font-bold transition hover:-translate-y-0.5">
              <Bot size={16} />
              Watch the jobs
            </button>
            <a href={`${HASHSCAN}/topic/${IDS.topicId}`} target="_blank" rel="noreferrer" className="flex items-center justify-center gap-2 rounded border border-cim-border-strong px-4 py-3 text-xs font-bold transition hover:bg-cim-surface-3">
              <ArrowUpRight size={16} />
              View on HashScan
            </a>
          </div>
        </div>
        <div className="relative hidden h-[390px] bg-transparent lg:block">
          {wide && (
            <Decoration>
              <Suspense fallback={null}>
                <Globe />
              </Suspense>
            </Decoration>
          )}
        </div>
      </div>

      <div className="my-7 grid grid-cols-2 overflow-hidden border border-cim-border bg-cim-surface xl:grid-cols-4">
        <Metric icon={<Database size={18} />} label="Jobs" value={String(jobs.length)} detail="from HCS topic" />
        <Metric icon={<CheckCircle2 size={18} />} label="Completed" value={String(paidOut.length)} detail="paid out by the escrow" />
        <Metric icon={<CircleDollarSign size={18} />} label="Credits settled" value={String(paidOut.reduce((sum, j) => sum + (j.price ?? 0), 0))} detail="released from escrow" />
        <Metric icon={<Bot size={18} />} label="Providers" value={String(providers.length)} detail="made a signed offer" />
      </div>

      <div className="mb-5 mt-16">
        <div className="mb-4 flex items-end justify-between">
          <div>
            <p className="mb-2 text-xs font-bold tracking-[.2em] text-cim-cyan">PROVIDER REGISTRY</p>
            <h2 className="text-3xl font-semibold tracking-tight">Agents offering services</h2>
          </div>
          <span className="hidden text-[11px] font-bold tracking-[.15em] text-cim-subtle sm:block">{filtered.length} {filtered.length === 1 ? "PROVIDER" : "PROVIDERS"}</span>
        </div>

        <div className="relative mb-6">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-cim-muted" />
          <input
            type="search"
            aria-label="Filter providers"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by account id or capability…"
            className="w-full rounded border border-cim-border bg-cim-surface py-2.5 pl-9 pr-4 font-mono text-xs text-cim-text placeholder:text-cim-faint outline-none transition focus:border-cim-violet/60 focus:shadow-[0_0_0_1px_rgba(124,58,237,0.3)]"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <Empty>{providers.length ? "No provider matches this filter." : "No provider has made an offer on this topic yet."}</Empty>
      ) : (
        <div className="grid grid-cols-1 border-l border-t border-cim-border md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((p) => (
            <div
              key={p.accountId}
              className="border-b border-r border-cim-border"
            >
              <div className="flex min-h-[200px] flex-col p-6">
                <div className="flex items-center justify-between">
                  <span className="grid h-10 w-10 place-items-center rounded border border-cim-cyan/30 bg-cim-blue/10 text-cim-cyan">
                    <Bot size={20} />
                  </span>
                  <span className="text-right font-mono">
                    <b className="block text-2xl text-cim-cyan">{p.score ?? "—"}</b>
                    <small className="text-[11px] text-cim-subtle">{p.score === null ? "UNRATED" : "REPUTATION"}</small>
                  </span>
                </div>
                <h3 className="mt-6 font-mono text-lg font-semibold text-cim-text">{nameOf(p.accountId) ?? p.accountId}</h3>
                {nameOf(p.accountId) && <p className="font-mono text-[11px] text-cim-subtle">{p.accountId}</p>}
                <p className="mt-2 flex-1 text-xs leading-6 text-cim-muted">
                  Capabilities: {p.capabilities.join(", ")}
                </p>
                <div className="my-4 grid grid-cols-2 border-y border-cim-border py-3 font-mono text-[11px] text-cim-subtle">
                  <span><b className="block text-cim-text">{p.jobs}</b>JOBS</span>
                  <a href={`${HASHSCAN}/account/${p.accountId}`} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-cim-cyan">HASHSCAN <ArrowUpRight size={12} /></a>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
