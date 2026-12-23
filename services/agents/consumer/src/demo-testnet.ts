/**
 * The same trade on Hedera testnet: HTS credits, the AgentEscrow contract and the public
 * HCS topic. It spends the operator's testnet HBAR and writes permanent public records.
 *
 * Needs .env (OPERATOR_ID / OPERATOR_KEY) and .hedera-state.json from `setup` and
 * `pnpm deploy:escrow`.
 *
 * Run: pnpm demo:testnet    (add --cheat to have a bad delivery disputed; an arbiter then settles it)
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLlmFromEnv } from '@agent-market/agent-kit';
import { createSdkEngine } from '@agent-market/mcp-server';
import { DataProviderAgent, syntheticCsv } from '@agent-market/provider';
import { buyOverMcp, printRecord } from './demo-shared.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const MIRROR_WAIT_MS = 60_000;
const cheat = process.argv.includes('--cheat');

process.loadEnvFile(resolve(REPO_ROOT, '.env'));
const { engine, hedera, reputation, topicId, tokenId, state } = await createSdkEngine({ repoRoot: REPO_ROOT });
try {
  console.log(`Hedera testnet · token ${tokenId} · topic ${topicId} · escrow ${hedera.escrowAddress}`);
  console.log(`provider ${state.provider.accountId} · consumer ${state.consumer.accountId}\n`);

  const provider = new DataProviderAgent({
    tokenId,
    llm: resolveLlmFromEnv(),
    ...(cheat ? { generate: (spec) => syntheticCsv({ ...spec, rows: 12 }) } : {}),
  });
  engine.bindAccount(provider.providerId, state.provider.accountId);
  engine.connectProvider(provider.profile, provider);
  engine.bindAccount('analysis-agent', state.consumer.accountId);

  console.log('Buying a dataset of 50 rows…\n');
  const purchase = await buyOverMcp(engine, 'analysis-agent', {
    goal: { capability: 'dataset', spec: { rows: 50, columns: ['id', 'score'] } },
    budget: 50,
    callTimeoutMs: 180_000,
  });

  console.log('Waiting for the Mirror Node to show the result…');
  const until = Date.now() + MIRROR_WAIT_MS;
  for (;;) {
    const report = await reputation.compute();
    const job = report.jobs.find((j) => j.jobId === purchase.jobId);
    if (job?.outcome === (cheat ? 'disputed' : 'completed') && job.steps.confirm) {
      printRecord(report, job);
      break;
    }
    if (Date.now() > until) throw new Error(`not visible after ${MIRROR_WAIT_MS / 1000}s (currently: ${job?.outcome ?? 'no record'}); try "pnpm reputation" later`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (cheat) {
    console.log(`\nThe credits are frozen. To settle, as the arbiter:\npnpm arbitrate ${purchase.jobId} ${state.consumer.accountId} ${state.provider.accountId} consumer`);
  }
  console.log(`\nhttps://hashscan.io/testnet/topic/${topicId}\nhttps://hashscan.io/testnet/contract/${hedera.escrowAddress}`);
} finally {
  hedera.close();
}
