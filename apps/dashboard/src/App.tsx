import { Activity, Award, LayoutGrid, ListTree, PanelLeftClose, PanelLeftOpen, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { ThemeToggle } from "./components/ThemeToggle";
import { BackgroundBeams } from "./components/ui/background-beams";
import { Empty } from "./components/shared";
import { HASHSCAN, IDS } from "./lib/config";
import { useMarket } from "./lib/useMarket";
import { AuditLog } from "./views/AuditLog";
import { Marketplace } from "./views/Marketplace";
import { Monitor } from "./views/Monitor";
import { Reputation } from "./views/Reputation";

type View = "marketplace" | "monitor" | "reputation" | "audit";

const nav = [
  { id: "marketplace" as const, label: "Marketplace", icon: LayoutGrid },
  { id: "monitor" as const, label: "Agent monitor", icon: Activity },
  { id: "reputation" as const, label: "Reputation", icon: Award },
  { id: "audit" as const, label: "Audit log", icon: ListTree },
];

const viewFromHash = (): View => nav.find((n) => `#${n.id}` === location.hash)?.id ?? "marketplace";

/** The current view lives in the URL, so reload, back and shared links work. */
function useView(): [View, (view: View) => void] {
  const [view, setView] = useState<View>(viewFromHash);
  useEffect(() => {
    const onChange = () => {
      setView(viewFromHash());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return [view, (next) => (location.hash = next)];
}

export default function App() {
  const [view, setView] = useView();
  const [collapsed, setCollapsed] = useState(false);
  const { source, snapshot, error } = useMarket();

  const status = source === "simulated" ? "SIMULATED DATA" : error ? "MIRROR NODE UNREACHABLE" : snapshot ? "LIVE FROM HEDERA" : "CONNECTING…";
  const statusDot = source === "live" && snapshot && !error ? "bg-cim-success" : "bg-cim-warning";
  const openJobs = snapshot?.report.jobs.filter((j) => ["in-progress", "in-review", "disputed"].includes(j.outcome)).length ?? 0;

  return (
    <div className="min-h-screen bg-cim-canvas text-cim-text">
      <BackgroundBeams />

      {/* ── sidebar ── */}
      <aside
        style={{ width: collapsed ? "72px" : "238px" }}
        className="fixed inset-y-0 left-0 z-40 hidden flex-col overflow-hidden border-r border-cim-border sidebar-glass backdrop-blur transition-[width] duration-200 ease-in-out md:flex"
      >
        <div className={`flex items-center pt-4 ${collapsed ? "justify-center px-2" : "justify-between px-3"}`}>
          <button onClick={() => setView("marketplace")} className="flex items-center gap-3 text-left">
            <img src="/cim-mark.webp" alt="CIM logo" className="h-10 w-10 flex-shrink-0 object-contain" />
            {!collapsed && (
              <span>
                <strong className="block text-sm tracking-[.16em]">CIM</strong>
                <small className="block text-[11px] tracking-[.14em] text-cim-muted">AGENT MARKET</small>
              </span>
            )}
          </button>
          {!collapsed && (
            <button onClick={() => setCollapsed(true)} className="ml-2 rounded p-1.5 text-cim-faint transition hover:bg-cim-surface-3 hover:text-cim-text" aria-label="Collapse sidebar">
              <PanelLeftClose size={15} />
            </button>
          )}
        </div>

        {collapsed && (
          <button onClick={() => setCollapsed(false)} className="mx-auto mt-3 rounded p-1.5 text-cim-faint transition hover:bg-cim-surface-3 hover:text-cim-text" aria-label="Expand sidebar">
            <PanelLeftOpen size={15} />
          </button>
        )}

        <nav className="mt-10 px-2">
          {!collapsed && <p className="mb-3 px-2 text-[11px] font-bold tracking-[.18em] text-cim-subtle">OPERATIONS</p>}
          <div className="space-y-1">
            {nav.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => setView(id)}
                title={collapsed ? label : undefined}
                aria-label={label}
                aria-current={view === id ? "page" : undefined}
                className={`relative flex w-full items-center gap-3 rounded-md border px-2.5 py-2.5 text-left text-sm transition ${collapsed ? "justify-center" : ""} ${
                  view === id
                    ? "border-cim-border-strong bg-cim-surface-2 text-cim-text before:absolute before:-left-[9px] before:h-5 before:w-[3px] before:bg-cim-cyan before:shadow-[0_0_14px_rgba(24,213,242,0.45)]"
                    : "border-transparent text-cim-muted hover:bg-cim-surface-3 hover:text-cim-text"
                }`}
              >
                <Icon size={17} className="flex-shrink-0" />
                {!collapsed && <span>{label}</span>}
                {!collapsed && id === "monitor" && openJobs > 0 && (
                  <i className="ml-auto grid h-5 min-w-5 place-items-center rounded-full bg-cim-cyan text-[11px] font-bold not-italic text-cim-on-accent">{openJobs}</i>
                )}
              </button>
            ))}
          </div>
        </nav>

        <div className={`mt-auto mx-2 mb-4 rounded-lg border border-cim-border bg-cim-surface-2 ${collapsed ? "p-2" : "p-4"}`}>
          {collapsed ? (
            <div className="grid place-items-center">
              <i className={`h-2 w-2 animate-pulse rounded-full ${statusDot} shadow-[0_0_10px_rgba(52,211,153,0.55)]`} />
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 text-[11px] font-bold tracking-[.12em] text-cim-cyan">
                <i className={`h-1.5 w-1.5 animate-pulse rounded-full ${statusDot} shadow-[0_0_10px_rgba(52,211,153,0.55)]`} />
                HEDERA TESTNET
              </div>
              <strong className="mt-3 block font-mono text-xs">{source === "simulated" ? "no topic" : `topic ${IDS.topicId}`}</strong>
              <small className="mt-1 block text-[11px] text-cim-muted">
                {status.toLowerCase()}
              </small>
            </>
          )}
        </div>
      </aside>

      {/* ── main ── */}
      <div className={`min-w-0 transition-[margin] duration-200 ease-in-out ${collapsed ? "md:ml-[72px]" : "md:ml-[238px]"}`}>
        <header className="sticky top-0 z-30 flex h-[72px] items-center justify-between border-b border-cim-border header-glass px-5 backdrop-blur-xl lg:px-10">
          <div className="flex items-center gap-2 text-xs font-bold tracking-[.12em] md:hidden">
            <img src="/cim-mark.webp" alt="CIM logo" className="h-[18px] w-[18px] object-contain" /> CIM
          </div>
          <div className="ml-auto flex items-center gap-5">
            <span className="hidden items-center gap-2 text-[11px] font-bold tracking-[.13em] text-cim-subtle sm:flex">
              <i className={`h-1.5 w-1.5 animate-pulse rounded-full ${statusDot}`} />
              {status}
            </span>
            <ThemeToggle />
            <a
              href={`${HASHSCAN}/topic/${IDS.topicId}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-2 rounded border border-cim-border-strong bg-cim-surface-2 px-3 py-2 text-[11px] font-bold tracking-[.08em] text-cim-text"
            >
              <ShieldCheck size={15} /> HCS AUDIT TRAIL
            </a>
          </div>
        </header>

        {source === "simulated" && (
          <p className="border-b border-cim-warning/40 bg-cim-warning/15 px-5 py-2.5 text-center text-sm font-semibold text-cim-warning">
            Simulated data. Nothing on this page comes from Hedera.
          </p>
        )}
        <main className="cyber-grid mx-auto min-h-[calc(100vh-72px)] max-w-[1500px] px-5 pb-24 pt-12 lg:px-10">
          {error && (
            <p role="status" className="mb-6 rounded border border-cim-warning/30 bg-cim-warning/10 px-4 py-3 text-sm text-cim-warning">
              Can't reach the Hedera Mirror Node, retrying. {snapshot ? "What you see may be out of date." : ""} ({error})
            </p>
          )}
          {!snapshot ? (
            !error && <Empty>Reading the audit topic and checking signatures…</Empty>
          ) : view === "marketplace" ? (
            <Marketplace snapshot={snapshot} onMonitor={() => setView("monitor")} />
          ) : view === "monitor" ? (
            <Monitor snapshot={snapshot} />
          ) : view === "reputation" ? (
            <Reputation snapshot={snapshot} />
          ) : (
            <AuditLog snapshot={snapshot} />
          )}
        </main>
      </div>

      <nav className="fixed inset-x-0 bottom-0 z-50 grid h-16 grid-cols-4 border-t border-cim-border sidebar-glass p-2 backdrop-blur md:hidden">
        {nav.map(({ id, label, icon: Icon }) => (
          <button key={id} aria-current={view === id ? "page" : undefined} onClick={() => setView(id)} className={`grid place-items-center rounded ${view === id ? "text-cim-cyan" : "text-cim-subtle"}`} aria-label={label}>
            <Icon size={19} />
          </button>
        ))}
      </nav>
    </div>
  );
}
