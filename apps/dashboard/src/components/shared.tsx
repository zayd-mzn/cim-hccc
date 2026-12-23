import type { JobTrace } from "@agent-market/reputation";
import { nameOf } from "../lib/config";
import { outcomeOf } from "../lib/format";

export function PageHead({ eyebrow, title, text }: { eyebrow: string; title: string; text: string }) {
  return (
    <div className="mb-12 max-w-3xl">
      <p className="mb-3 text-xs font-bold tracking-[.2em] text-cim-cyan">{eyebrow}</p>
      <h1 className="text-4xl font-semibold tracking-[-.045em] sm:text-6xl">{title}</h1>
      <p className="mt-5 max-w-2xl leading-7 text-cim-muted">{text}</p>
    </div>
  );
}

export function Metric({ icon, label, value, detail }: { icon: React.ReactNode; label: string; value: string; detail: string }) {
  return (
    <div className="-mb-px -mr-px flex gap-3 border-b border-r border-cim-border p-5 text-cim-cyan">
      <span>{icon}</span>
      <span>
        <small className="block text-[11px] font-bold uppercase tracking-[.08em] text-cim-muted">{label}</small>
        <strong className="mt-2 block font-mono text-2xl tabular-nums text-cim-text">{value}</strong>
        <em className="mt-1 block text-[11px] not-italic text-cim-subtle">{detail}</em>
      </span>
    </div>
  );
}

export function OutcomeBadge({ job }: { job: JobTrace }) {
  const { label, className } = outcomeOf(job);
  return <span className={`rounded border px-1.5 py-0.5 font-mono text-[11px] font-bold uppercase ${className}`}>{label}</span>;
}

/** An account id, with its friendly name if we know one. */
export function Account({ id }: { id: string }) {
  const name = nameOf(id);
  return name ? <><b className="font-semibold text-cim-text">{name}</b> {id}</> : <>{id || "—"}</>;
}

export function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-[200px] place-items-center rounded border border-cim-border bg-cim-surface px-6 text-center text-sm text-cim-muted">
      {children}
    </div>
  );
}
