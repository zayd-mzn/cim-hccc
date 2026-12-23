/**
 * Two agents trade through the Agent Market, everything in memory: no network, no keys.
 * With OPENAI_API_KEY set, both agents are driven by the model.
 *
 * Run: pnpm demo            (add --cheat to see a bad delivery disputed)
 */
import { resolveLlmFromEnv } from '@agent-market/agent-kit';
import { createInMemoryEngine } from '@agent-market/mcp-server';
import { DataProviderAgent, syntheticCsv } from '@agent-market/provider';
import { buyOverMcp, printRecord } from './demo-shared.js';

const cheat = process.argv.includes('--cheat');
const { engine, hedera, reputation, tokenId } = await createInMemoryEngine();

const provider = new DataProviderAgent({
  tokenId,
  llm: resolveLlmFromEnv(),
  ...(cheat ? { generate: (spec) => syntheticCsv({ ...spec, rows: 12 }) } : {}),
});
const providerAccount = await hedera.createAccount('provider');
engine.bindAccount(provider.providerId, providerAccount.accountId);
engine.connectProvider(provider.profile, provider);

const consumerAccount = await hedera.createAccount('consumer');
hedera.grant(consumerAccount.accountId, 1000);
engine.bindAccount('analysis-agent', consumerAccount.accountId);

const balances = async (when: string) =>
  console.log(
    `${when}: consumer ${await hedera.balanceOf(consumerAccount.accountId)} credits · provider ${await hedera.balanceOf(providerAccount.accountId)} credits\n`,
  );

await balances('Before');
const purchase = await buyOverMcp(engine, 'analysis-agent', {
  goal: { capability: 'dataset', spec: { rows: 100, columns: ['id', 'score'] } },
  budget: 50,
});
await balances('After');

const report = await reputation.compute();
printRecord(report, report.jobs.find((j) => j.jobId === purchase.jobId)!);
if (purchase.verdict !== (cheat ? 'disputed' : 'released')) process.exitCode = 1;
