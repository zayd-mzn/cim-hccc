/** Where the dashboard reads from. Everything can be overridden in .env.local. */
const env = import.meta.env as Record<string, string | undefined>;

export const MIRROR_BASE = env.VITE_MIRROR_BASE || "https://testnet.mirrornode.hedera.com";
export const HASHSCAN = "https://hashscan.io/testnet";

export const IDS = {
  topicId: env.VITE_TOPIC_ID || "0.0.11431745",
  /** Current escrow contract first, then earlier deployments whose history still counts. */
  escrowContractIds: (env.VITE_ESCROW_ID || "0.0.11999940,0.0.11431806").split(",").map((id) => id.trim()),
};

/**
 * Friendly names for known accounts, "id=Name,id=Name". They are labels chosen here, not
 * something the ledger vouches for, so the account id is always shown next to them.
 */
const NAMES = new Map(
  (env.VITE_ACCOUNT_NAMES ?? "0.0.11431747=Buyer,0.0.11431749=SureData,0.0.12002974=QuickData")
    .split(",")
    .map((pair) => pair.split("=").map((s) => s.trim()) as [string, string]),
);
export const nameOf = (accountId: string): string | undefined => NAMES.get(accountId);

/** Built-in sample data, only when asked for: VITE_USE_MOCK=1, or ?simulated in the URL. */
export const SIMULATED =
  env.VITE_USE_MOCK === "1" || (typeof location !== "undefined" && new URLSearchParams(location.search).has("simulated"));
