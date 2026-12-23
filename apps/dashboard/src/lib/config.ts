/** Where the dashboard reads from. Everything can be overridden in .env.local. */
const env = import.meta.env as Record<string, string | undefined>;

export const MIRROR_BASE = env.VITE_MIRROR_BASE || "https://testnet.mirrornode.hedera.com";
export const HASHSCAN = "https://hashscan.io/testnet";

export const IDS = {
  topicId: env.VITE_TOPIC_ID || "0.0.11431745",
  /** Current escrow contract first, then earlier deployments whose history still counts. */
  escrowContractIds: (env.VITE_ESCROW_ID || "0.0.11999940,0.0.11431806").split(",").map((id) => id.trim()),
};

/** Built-in sample data, only when asked for: VITE_USE_MOCK=1, or ?simulated in the URL. */
export const SIMULATED =
  env.VITE_USE_MOCK === "1" || (typeof location !== "undefined" && new URLSearchParams(location.search).has("simulated"));
