/** Shared bootstrap for the testnet scripts: loads .env + .hedera-state.json from the repo root. */
import { config } from 'dotenv';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const statePath = resolve(root, '.hedera-state.json');
config({ path: resolve(root, '.env'), quiet: true } as Parameters<typeof config>[0]);

export function loadState() {
  if (!existsSync(statePath)) throw new Error(`no ${statePath} (run setup:testnet first)`);
  return JSON.parse(readFileSync(statePath, 'utf8'));
}

/**
 * Adds the arbiter's key, from ARBITER_KEY (DER) or .hedera-arbiter.json. Kept apart from the
 * state file so that the marketplace server never has it.
 */
export function withArbiter(state: ReturnType<typeof loadState>) {
  const arbiter = state.escrow?.arbiter;
  if (!arbiter) throw new Error('no escrow.arbiter in .hedera-state.json (run: pnpm deploy:escrow)');
  const file = resolve(root, '.hedera-arbiter.json');
  const key = process.env.ARBITER_KEY ?? (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).key : undefined);
  if (!key) throw new Error(`set ARBITER_KEY to the key of ${arbiter}, or put it in .hedera-arbiter.json`);
  return { ...state, keys: { ...state.keys, [arbiter]: key } };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const nowSecs = () => Math.floor(Date.now() / 1000);

/** Runs `fn`, expecting it to be rejected by the contract. */
export async function expectRejected(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.log(`${label}: rejected as expected (${String(e).split('\n')[0]!.slice(0, 90)})`);
    return;
  }
  throw new Error(`${label}: succeeded but must not`);
}
