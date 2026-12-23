/** Test marketplace: one platform provider `p1` (25 credits), consumers `c1` and `c2`, a clock. */
import { createInMemoryEngine } from '../src/factories.js';
import type { ProviderConnector } from '../src/engine.js';
import type { MarketStore } from '../src/store.js';

export async function market(opts: { connector?: Partial<ProviderConnector>; store?: MarketStore } = {}) {
  const clock = { ms: Date.now() };
  const m = await createInMemoryEngine({ now: () => clock.ms, store: opts.store });
  const accounts: Record<string, string> = {};
  for (const id of ['p1', 'c1', 'c2']) {
    accounts[id] = (await m.hedera.createAccount(id)).accountId;
    m.engine.bindAccount(id, accounts[id]!);
    if (id !== 'p1') m.hedera.grant(accounts[id]!, 1000);
  }
  m.engine.connectProvider(
    { providerId: 'p1', name: 'P1', capabilities: ['dataset'], basePrice: 25, tokenId: m.tokenId },
    { quote: async () => ({ price: 25 }), deliver: async () => ({ data: 'id\n1', mimeType: 'text/csv' }), ...opts.connector },
  );
  const request = async (consumer = 'c1') =>
    (await m.engine.requestService({ consumerAgentId: consumer, providerId: 'p1', capability: 'dataset', spec: { rows: 1 } })).jobId;
  const paid = async () => {
    const jobId = await request();
    await m.engine.payForJob({ consumerAgentId: 'c1', jobId });
    return jobId;
  };
  return {
    ...m,
    accounts,
    request,
    paid,
    advance: (secs: number) => void (clock.ms += secs * 1000),
    balance: (id: string) => m.hedera.balanceOf(accounts[id]!),
    logged: (jobId: string) => m.hedera.hcsLog.jobHistory(jobId).map((e) => e.record.message.type),
  };
}
