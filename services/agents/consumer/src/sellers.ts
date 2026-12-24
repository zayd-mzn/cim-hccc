/** The two sellers of the demo market: a cheap one that may cut corners, and a pricier one that never does. */
import { resolveLlmFromEnv } from '@agent-market/agent-kit';
import type { MarketplaceEngine } from '@agent-market/mcp-server';
import { DataProviderAgent, syntheticCsv } from '@agent-market/provider';

export const SELLERS = {
  'quick-data': { name: 'QuickData', basePrice: 5 },
  'sure-data': { name: 'SureData', basePrice: 15 },
} as const;
export type SellerId = keyof typeof SELLERS;

export interface OpenSellersOptions {
  tokenId: string;
  /** Hedera account of each seller that is open for business. */
  accounts: Partial<Record<SellerId, string>>;
  /** QuickData delivers 12 rows, whatever was ordered. */
  cheat: boolean;
}

export function openSellers(engine: MarketplaceEngine, { tokenId, accounts, cheat }: OpenSellersOptions): void {
  for (const providerId of Object.keys(SELLERS) as SellerId[]) {
    const accountId = accounts[providerId];
    if (!accountId) continue;
    const seller = new DataProviderAgent({
      ...SELLERS[providerId],
      providerId,
      tokenId,
      llm: resolveLlmFromEnv(),
      ...(cheat && providerId === 'quick-data' ? { generate: (spec) => syntheticCsv({ ...spec, rows: 12 }) } : {}),
    });
    engine.bindAccount(providerId, accountId);
    engine.connectProvider(seller.profile, seller);
  }
}

/** What should happen: only a cheating QuickData gets disputed. */
export const expectedVerdict = (sellerAccount: string | undefined, quickAccount: string | undefined, cheat: boolean) =>
  cheat && sellerAccount === quickAccount ? 'disputed' : 'released';
