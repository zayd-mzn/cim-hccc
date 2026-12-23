/**
 * One-time testnet bootstrap. Creates the token, topic and three custodial accounts, funds the
 * consumer, and writes ids + keys to <repo>/.hedera-state.json (gitignored — contains keys).
 */
import { existsSync, writeFileSync } from 'node:fs';
import { SdkHederaClient } from '../src/sdk-client.js';
import { statePath } from './env.js';

if (existsSync(statePath)) {
  throw new Error(`${statePath} already exists and holds the only copy of its keys. Move it away first.`);
}

const h = SdkHederaClient.fromEnv();
try {
  const { tokenId } = await h.createToken();
  const { topicId } = await h.createTopic();
  const consumer = await h.createAccount('consumer');
  const provider = await h.createAccount('provider');
  const mcp = await h.createAccount('mcp-server');
  const out = { tokenId, topicId, consumer, provider, mcp, ...h.exportState() };
  writeFileSync(statePath, JSON.stringify(out, null, 2), { mode: 0o600 });
  await h.grantCredits(consumer.accountId, 100_000);
  console.log({ tokenId, topicId, consumer: consumer.accountId, provider: provider.accountId, mcp: mcp.accountId });
  console.log('Next: pnpm deploy:escrow');
} finally {
  h.close();
}
