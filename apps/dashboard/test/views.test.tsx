/** Every view renders real report data, and hostile text from the topic stays text. */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { simulatedSnapshot } from "../src/lib/simulated";
import { AuditLog } from "../src/views/AuditLog";
import { Marketplace } from "../src/views/Marketplace";
import { Monitor } from "../src/views/Monitor";
import { Reputation } from "../src/views/Reputation";

const snapshot = simulatedSnapshot(Date.parse("2026-12-01T12:00:00Z"));
const empty = { ...snapshot, rows: [], report: { ...snapshot.report, jobs: [], providers: [], anomalies: [] } };

beforeAll(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});

describe("views", () => {
  it("marketplace counts only what the escrow paid", () => {
    const html = renderToStaticMarkup(<Marketplace snapshot={snapshot} onMonitor={() => {}} />);
    const paid = snapshot.report.jobs.filter((j) => j.outcome === "completed");
    expect(html).toContain(`>${paid.length}</strong>`);
    expect(html).toContain(`>${paid.reduce((sum, j) => sum + (j.price ?? 0), 0)}</strong>`);
    expect(html).toContain("0.0.2001");
  });

  it("monitor and reputation show jobs and scores", () => {
    expect(renderToStaticMarkup(<Monitor snapshot={snapshot} />)).toContain("disputed");
    expect(renderToStaticMarkup(<Reputation snapshot={snapshot} />)).toContain("0.0.2001");
  });

  it("the monitor shows why the buyer chose the seller", () => {
    expect(renderToStaticMarkup(<Monitor snapshot={snapshot} />)).toContain("THE BUYER&#x27;S REASON");
  });

  it("a job still being agreed on is not shown as stopped", () => {
    const now = Date.now();
    const base = snapshot.report.jobs[0]!;
    const show = (at: number) => {
      const job = { ...base, outcome: "abandoned" as const, steps: { request: { ...base.steps.request!, at } } };
      return renderToStaticMarkup(<Monitor snapshot={{ ...snapshot, report: { ...snapshot.report, jobs: [job] } }} />);
    };
    expect(show(now - 5_000)).toContain("agreeing on the terms");
    expect(show(now - 10 * 60_000)).toContain("stopped before any payment");
  });

  it("an empty topic is not an error", () => {
    for (const html of [
      renderToStaticMarkup(<Marketplace snapshot={empty} onMonitor={() => {}} />),
      renderToStaticMarkup(<Monitor snapshot={empty} />),
      renderToStaticMarkup(<Reputation snapshot={empty} />),
      renderToStaticMarkup(<AuditLog snapshot={empty} />),
    ]) expect(html).not.toMatch(/NaN|undefined/);
  });

  it("the audit log shows the newest 100 and escapes what strangers write", () => {
    const row = snapshot.rows[0]!;
    const rows = Array.from({ length: 250 }, (_, i) => ({ ...row, sequenceNumber: i + 1, from: "<img src=x>" }));
    const html = renderToStaticMarkup(<AuditLog snapshot={{ ...snapshot, rows }} />);
    expect(html.match(/<tr /g)).toHaveLength(100);
    expect(html).toContain("Show 100 older messages");
    expect(html).toContain(">250</td>");
    expect(html).not.toContain("<img src=x>");
  });
});
