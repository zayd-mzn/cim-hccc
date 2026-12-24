import { ShieldCheck, Zap } from "lucide-react";
import { useState } from "react";
import { PageHead } from "../components/shared";
import type { Snapshot } from "../lib/feed";
import { shortId, utc } from "../lib/format";

const PAGE = 100;

export function AuditLog({ snapshot: { rows } }: { snapshot: Snapshot }) {
  const [shown, setShown] = useState(PAGE);
  const newestFirst = rows.slice(-shown).reverse();

  return (
    <section className="view-enter pb-20">
      <PageHead
        eyebrow="IMMUTABLE RECORD"
        title="HCS audit log"
        text="Every message on the topic, in the order Hedera agreed on. Your browser checks each hash and signature. Anyone can write here, so rejected messages are shown with the reason."
      />
      <div className="overflow-x-auto rounded-lg border border-cim-border bg-cim-surface">
        <table className="w-full text-left font-mono text-xs">
          <thead className="border-b border-cim-border bg-cim-surface-2 text-cim-subtle">
            <tr>
              <th className="px-4 py-3 font-bold tracking-widest">SEQ</th>
              <th className="px-4 py-3 font-bold tracking-widest">TYPE</th>
              <th className="px-4 py-3 font-bold tracking-widest">JOB</th>
              <th className="px-4 py-3 font-bold tracking-widest">FROM → TO</th>
              <th className="px-4 py-3 font-bold tracking-widest">CHECK</th>
              <th className="px-4 py-3 font-bold tracking-widest">CONSENSUS (UTC)</th>
            </tr>
          </thead>
          <tbody>
            {newestFirst.map((e) => (
                <tr key={e.sequenceNumber} className="border-b border-cim-border/50 text-cim-text">
                  <td className="px-4 py-2.5">{e.sequenceNumber}</td>
                  <td className="px-4 py-2.5">
                    <span className="rounded border border-cim-border bg-cim-surface-2 px-1.5 py-0.5 text-cim-cyan">{e.type}</span>
                  </td>
                  <td className="px-4 py-2.5">{shortId(e.jobId)}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-cim-muted">{e.from} → {e.to}</td>
                  <td className="px-4 py-2.5">
                    {e.problem ? (
                      <span className="text-cim-danger">{e.problem}</span>
                    ) : (
                      <span className="flex items-center gap-1 text-cim-success"><ShieldCheck size={13} /> valid</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-cim-subtle">{utc(e.at)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown && (
        <button onClick={() => setShown(shown + PAGE)} className="mt-4 rounded border border-cim-border-strong px-4 py-2 text-xs font-bold transition hover:bg-cim-surface-3">
          Show {Math.min(PAGE, rows.length - shown)} older messages
        </button>
      )}
      <p className="mt-4 flex items-center gap-2 font-mono text-[11px] text-cim-subtle">
        <Zap size={11} className="text-cim-cyan" />
        {rows.length} {rows.length === 1 ? "message" : "messages"} · {rows.filter((r) => r.problem).length} rejected
      </p>
    </section>
  );
}
