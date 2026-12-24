/** The marketplace the runnable servers host: a backend plus one built-in provider. */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInMemoryEngine, createSdkEngine } from './factories.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEMO_PROVIDER_ID = 'demo-provider';

/** MARKET_NETWORK=testnet settles on Hedera; anything else runs in memory. */
export async function createDemoMarket() {
  if (process.env.MARKET_NETWORK === 'testnet') {
    process.loadEnvFile(resolve(REPO_ROOT, '.env'));
    const { engine, tokenId, state } = await createSdkEngine({ repoRoot: REPO_ROOT });
    addProvider(engine, tokenId, state.provider.accountId);
    return { engine, network: 'hedera-testnet' };
  }
  const { engine, hedera, tokenId } = await createInMemoryEngine();
  addProvider(engine, tokenId, (await hedera.createAccount('demo-provider')).accountId);
  return { engine, network: 'in-memory (simulated)' };
}

function addProvider(engine: Awaited<ReturnType<typeof createInMemoryEngine>>['engine'], tokenId: string, accountId: string): void {
  engine.bindAccount(DEMO_PROVIDER_ID, accountId);
  engine.connectProvider(
    { providerId: DEMO_PROVIDER_ID, name: 'Demo Data Provider', capabilities: ['dataset'], basePrice: 10, tokenId },
    {
      quote: async () => ({ price: 10 }),
      deliver: async ({ spec }) => {
        const rows = typeof spec.rows === 'number' ? Math.min(Math.max(Math.floor(spec.rows), 1), 1000) : 3;
        const columns = Array.isArray(spec.columns) && spec.columns.length ? spec.columns.map(String) : ['id', 'value'];
        const body = Array.from({ length: rows }, (_, i) => columns.map((_c, j) => (j === 0 ? i + 1 : (i * 37 + j * 11) % 100)).join(','));
        return { data: [columns.join(','), ...body].join('\n'), mimeType: 'text/csv' };
      },
    },
  );
}
