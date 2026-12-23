/**
 * The same market on Hedera testnet: HTS credits, the AgentEscrow contract and the public
 * HCS topic. It spends the operator's testnet HBAR and writes permanent public records.
 *
 * Needs .env (OPERATOR_ID / OPERATOR_KEY) and .hedera-state.json from `setup:testnet` and
 * `pnpm deploy:escrow`. `pnpm add-seller quick-data` opens the second seller's account.
 *
 * Run: pnpm demo:testnet                     one purchase
 *      pnpm demo:testnet --cheat             the cheap seller delivers too little; buying from it ends in a dispute
 *      pnpm demo:testnet --only quick-data   only this seller is open
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSdkEngine } from '@agent-market/mcp-server';
import { brain, buyOverMcp, printRecord } from './demo-shared.js';
import { SELLERS, expectedVerdict, openSellers, type SellerId } from './sellers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const MIRROR_WAIT_MS = 60_000;
const cheat = process.argv.includes('--cheat');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
if (only !== undefined && !(only in SELLERS)) throw new Error(`--only takes one of: ${Object.keys(SELLERS).join(', ')}`);

process.loadEnvFile(resolve(REPO_ROOT, '.env'));
const { engine, hedera, reputation, topicId, tokenId, state } = await createSdkEngine({ repoRoot: REPO_ROOT });
try {
  const all: Partial<Record<SellerId, string>> = { 'sure-data': state.provider.accountId, 'quick-data': state.sellers?.['quick-data']?.accountId };
  const accounts = only ? { [only]: all[only as SellerId] } : all;
  if (!Object.values(accounts).some(Boolean)) throw new Error(`${only} has no account yet: run pnpm add-seller ${only}`);
  openSellers(engine, { tokenId, accounts, cheat });
  engine.bindAccount('analysis-agent', state.consumer.accountId);

  console.log(`Hedera testnet · escrow ${hedera.escrowAddress} · topic ${topicId}`);
  console.log(`Agents: ${brain()}\n`);
  const purchase = await buyOverMcp(engine, 'analysis-agent', {
    goal: { capability: 'dataset', spec: { rows: 50, columns: ['id', 'score'] } },
    budget: 50,
    callTimeoutMs: 180_000,
  });

  console.log('Waiting for the Mirror Node to show the result…');
  const outcome = purchase.verdict === 'disputed' ? 'disputed' : 'completed';
  const until = Date.now() + MIRROR_WAIT_MS;
  for (;;) {
    const report = await reputation.compute();
    const job = report.jobs.find((j) => j.jobId === purchase.jobId);
    if (job?.outcome === outcome && job.steps.confirm) {
      printRecord(report, job);
      if (outcome === 'disputed') console.log(`\nThe credits are frozen. To settle, as the arbiter:\npnpm arbitrate ${job.jobId} ${job.consumer} ${job.provider} consumer`);
      if (purchase.verdict !== expectedVerdict(job.provider, all['quick-data'], cheat)) process.exitCode = 1;
      break;
    }
    if (Date.now() > until) throw new Error(`not visible after ${MIRROR_WAIT_MS / 1000}s (currently: ${job?.outcome ?? 'no record'}); try "pnpm reputation" later`);
    await new Promise((r) => setTimeout(r, 3000));
  }
} finally {
  hedera.close();
}
