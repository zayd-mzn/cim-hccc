import { useEffect, useState } from "react";
import { MirrorNodeClient } from "@agent-market/reputation";
import { IDS, MIRROR_BASE, SIMULATED } from "./config";
import { MarketFeed, type Snapshot } from "./feed";
import { simulatedSnapshot } from "./simulated";

const POLL_MS = 5000;

export interface Market {
  source: "live" | "simulated";
  /** Undefined until the first successful read. Never replaced by sample data. */
  snapshot?: Snapshot;
  /** The last poll failed; the snapshot may be out of date. */
  error?: string;
}

/** Live chain data, refreshed while the tab is visible. */
export function useMarket(): Market {
  const [market, setMarket] = useState<Market>(() =>
    SIMULATED ? { source: "simulated", snapshot: simulatedSnapshot(Date.now()) } : { source: "live" },
  );

  useEffect(() => {
    if (SIMULATED) return;
    const feed = new MarketFeed(new MirrorNodeClient(MIRROR_BASE), IDS.topicId, IDS.escrowContractIds);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;

    // Each poll schedules the next, so slow responses never overlap.
    const tick = async () => {
      if (!document.hidden) {
        try {
          const snapshot = await feed.poll();
          if (!stopped) setMarket({ source: "live", snapshot });
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          if (!stopped) setMarket((prev) => ({ ...prev, error }));
        }
      }
      if (!stopped) timer = setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  return market;
}
