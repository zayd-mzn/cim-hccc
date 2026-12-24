/**
 * Open a testnet account for one more seller and keep it in .hedera-state.json.
 *
 *   pnpm add-seller <seller-id>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { SdkHederaClient } from '../src/sdk-client.js';
import { loadState, statePath } from './env.js';

const id = process.argv.slice(2).filter((a) => a !== '--')[0];
if (!id || !/^[a-z][a-z0-9-]{1,40}$/.test(id)) {
  console.error('usage: pnpm add-seller <seller-id>');
  process.exit(2);
}
const state = loadState();
if (state.sellers?.[id]) throw new Error(`${id} already has account ${state.sellers[id].accountId}`);

const save = (change: (current: ReturnType<typeof loadState>) => void) => {
  const current = JSON.parse(readFileSync(statePath, 'utf8'));
  change(current);
  writeFileSync(statePath, JSON.stringify(current, null, 2), { mode: 0o600 });
};
const h = SdkHederaClient.fromEnv(state, {
  // The key is written as soon as the account exists, so it cannot be lost.
  onStateChange: ({ keys }) => save((s) => (s.keys = { ...s.keys, ...keys })),
});
try {
  const account = await h.createAccount(id);
  save((s) => (s.sellers = { ...s.sellers, [id]: account }));
  console.log(`${id}: ${account.accountId}`);
} finally {
  h.close();
}
