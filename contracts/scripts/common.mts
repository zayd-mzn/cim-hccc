import { config } from 'dotenv';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Hbar, PrivateKey } from '@hiero-ledger/sdk';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
config({ path: resolve(root, '.env') });
export const statePath = resolve(root, '.hedera-state.json');
export const loadState = () => JSON.parse(readFileSync(statePath, 'utf8'));
export const saveState = (s: unknown) => writeFileSync(statePath, JSON.stringify(s, null, 2), { mode: 0o600 });

/** A client that acts AS the given account (msg.sender in the contract = that account). */
export function clientFor(accountId: string, keyDer: string): Client {
  const c = Client.forTestnet();
  c.setOperator(accountId, PrivateKey.fromStringDer(keyDer));
  c.setDefaultMaxTransactionFee(new Hbar(20));
  return c;
}

/** Long-zero EVM address of any 0.0.N entity (token, account without alias, contract). */
export const toEvm = (id: string): string => '0x' + BigInt(id.split('.')[2]!).toString(16).padStart(40, '0');
