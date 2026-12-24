import { describe, expect, it } from "vitest";
import { MirrorNodeClient } from "@agent-market/reputation";
import { buildDecision, buildOffer, buildRequest, toHcsRecord } from "@agent-market/protocol";
import { MarketFeed, buildSnapshot } from "../src/lib/feed";
import { simulatedSnapshot } from "../src/lib/simulated";

const NOW = Date.parse("2026-12-01T12:00:00Z");

describe("simulated data", () => {
  const { rows, report } = simulatedSnapshot(NOW);

  it("shows every state a job can be in", () => {
    expect(report.jobs.map((j) => j.outcome)).toEqual([
      "completed", "completed", "completed", "refunded", "completed", "disputed", "in-review", "in-progress",
    ]);
  });

  it("rejects the forged message without blaming the provider it names", () => {
    expect(rows.filter((r) => r.problem)).toMatchObject([{ from: "0.0.2001", problem: expect.stringMatching(/signature/) }]);
    expect(report.providers.every((p) => p.anomalies === 0)).toBe(true);
    expect(report.providers[0]).toMatchObject({ accountId: "0.0.2001", completed: 3 });
  });
});

describe("reasons", () => {
  const jobId = "10000000-0000-4000-8000-000000000001";
  const [buyer, seller, stranger] = ["0.0.1", "0.0.2", "0.0.3"] as const;
  const at = (i: number) => new Date(NOW + i * 1000).toISOString();
  const messages = [
    buildRequest({ jobId, fromAgent: buyer, toAgent: seller }, { capability: "d", spec: {} }),
    buildOffer({ jobId, fromAgent: seller, toAgent: buyer }, { price: 5, tokenId: "0.0.9", contractAddress: "0.0.8", expiresAt: at(60), deliverBy: at(600), reviewWindow: 600 }),
    buildDecision({ jobId, fromAgent: buyer }, { rationale: "best record" }),
    buildDecision({ jobId, fromAgent: stranger }, { rationale: "planted by an outsider" }),
    buildDecision({ jobId, fromAgent: buyer }, { rationale: "forged in the buyer's name" }),
  ];
  const entries = messages.map((m, i) => ({ sequenceNumber: i + 1, consensusTimestamp: at(i), record: toHcsRecord({ ...m, timestamp: at(i), signature: "s" }) }));

  it("shows only what the job's own agents signed", () => {
    const { decisions, report } = buildSnapshot(entries, [], new Set([1, 2, 3, 4]), NOW + 10_000);
    expect(report.jobs).toHaveLength(1);
    expect(decisions.get(jobId)).toEqual([{ sequenceNumber: 3, from: buyer, text: "best record" }]);
  });
});

describe("live feed", () => {
  it("keeps unsigned messages out of jobs, lists them, and recovers from an outage", async () => {
    const record = toHcsRecord({ ...buildRequest({ jobId: crypto.randomUUID(), fromAgent: "0.0.5", toAgent: "0.0.6" }, { capability: "d", spec: {} }), signature: "00" });
    let keysDown = true;
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (url.includes("/topics/")) {
        return reply({ messages: url.includes("gt:") ? [] : [{ sequence_number: 9, consensus_timestamp: "1.0", message: btoa(JSON.stringify(record)) }] });
      }
      if (url.includes("/accounts/")) return keysDown ? reply({}, 503) : reply({ key: { _type: "ED25519", key: "ab".repeat(32) } });
      return reply({ logs: [] });
    }) as unknown as typeof fetch;

    const feed = new MarketFeed(new MirrorNodeClient("https://m", { fetchImpl, retries: 0 }), "0.0.1", ["0.0.2"]);
    await expect(feed.poll()).rejects.toThrow("503"); // an outage is not a forgery
    keysDown = false;
    const snapshot = await feed.poll();
    expect(snapshot.rows).toMatchObject([{ sequenceNumber: 9, type: "request", problem: expect.stringMatching(/signature/) }]);
    expect(snapshot.report.jobs).toEqual([]);
    expect((await feed.poll()).rows).toHaveLength(1);
    expect(urls.filter((u) => u.includes("/topics/") && !u.includes("gt:"))).toHaveLength(1);
  });
});
