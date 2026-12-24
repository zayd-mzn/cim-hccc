/**
 * Build a MarketplaceEngine on either backend. Engine, tools and agents are identical;
 * only the injected clients differ.
 *
 *   createInMemoryEngine() — no network, no secrets; demos, tests, CI.
 *   createSdkEngine()      — Hedera testnet, configured from .env + .hedera-state.json.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  InMemoryEscrowClient,
  InMemoryHederaClient,
  SdkHederaClient,
  type SdkClientState,
} from '@agent-market/hedera-core';
import { ReputationEngine, hcsLogSource, mirrorSource } from '@agent-market/reputation';
import { MarketplaceEngine } from './engine.js';
import { FileMarketStore, writeJsonAtomic, type MarketStore } from './store.js';
import { X402PaymentGateway } from './x402-gateway.js';

export async function createInMemoryEngine(options: { store?: MarketStore; now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const hedera = new InMemoryHederaClient();
  const escrow = new InMemoryEscrowClient(hedera, () => Math.floor(now() / 1000));
  const { topicId } = await hedera.createTopic();
  const { tokenId } = await hedera.createToken();
  const reputation = new ReputationEngine({
    source: hcsLogSource(hedera.hcsLog, {
      topicId,
      escrowEvents: () => escrow.events,
      verifySignature: (m) => hedera.verifyMessage(m),
    }),
    now,
  });
  const payment = new X402PaymentGateway(escrow, hedera);
  const engine = new MarketplaceEngine({ hedera, payment, topicId, tokenId, reputation, reputationTtlMs: 0, store: options.store, now });
  return { engine, hedera, escrow, payment, reputation, topicId, tokenId };
}

/** Shape of .hedera-state.json, written by hedera-core/scripts/setup.ts and contracts deploy. */
interface HederaStateFile extends SdkClientState {
  tokenId: string;
  topicId: string;
  consumer: { accountId: string };
  provider: { accountId: string };
  mcp: { accountId: string };
  /** More sellers, from `pnpm add-seller`. */
  sellers?: Record<string, { accountId: string }>;
  previousEscrows?: { contractId: string }[];
}

/**
 * Testnet engine. Load .env first (OPERATOR_ID / OPERATOR_KEY). Keys of agents that register
 * are added to .hedera-state.json, and jobs are kept in .agent-market/, both at `repoRoot`.
 */
export async function createSdkEngine(options: { repoRoot: string }) {
  const statePath = resolve(options.repoRoot, '.hedera-state.json');
  const readState = () => JSON.parse(readFileSync(statePath, 'utf8')) as HederaStateFile;
  const state = readState();

  if (state.escrow?.arbiter && state.keys[state.escrow.arbiter]) {
    console.error('[market] warning: this server holds the key of the dispute arbiter, so it can decide its own disputes');
  }
  const hedera = SdkHederaClient.fromEnv(state, {
    // Merge into what is on disk now: other scripts write this file too.
    onStateChange: ({ keys }) => {
      const current = readState();
      writeJsonAtomic(statePath, { ...current, keys: { ...current.keys, ...keys } });
    },
  });
  const reputation = new ReputationEngine({
    source: mirrorSource({
      topicId: state.topicId,
      escrowContractIds: [state.escrow, ...(state.previousEscrows ?? [])].flatMap((e) => (e ? [e.contractId] : [])),
    }),
  });
  const engine = new MarketplaceEngine({
    hedera,
    payment: new X402PaymentGateway(hedera, hedera),
    topicId: state.topicId,
    tokenId: state.tokenId,
    reputation,
    reputationTtlMs: 15_000,
    store: new FileMarketStore(resolve(options.repoRoot, '.agent-market/market.json')),
  });
  return { engine, hedera, reputation, topicId: state.topicId, tokenId: state.tokenId, state };
}
