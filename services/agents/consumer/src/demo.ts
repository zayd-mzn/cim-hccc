/**
 * A buyer and two sellers trade through the Agent Market, everything in memory: no network, no keys.
 * With OPENAI_API_KEY set, all three are driven by the model.
 *
 * Run: pnpm demo            one purchase
 *      pnpm demo --cheat    the cheap seller cheats, an arbiter refunds the buyer, and the buyer shops again
 */
import { createInMemoryEngine } from '@agent-market/mcp-server';
import { brain, buyOverMcp, printRecord } from './demo-shared.js';
import { expectedVerdict, openSellers } from './sellers.js';

const cheat = process.argv.includes('--cheat');
const { engine, hedera, escrow, reputation, tokenId } = await createInMemoryEngine();

const quick = (await hedera.createAccount('quick-data')).accountId;
const sure = (await hedera.createAccount('sure-data')).accountId;
openSellers(engine, { tokenId, accounts: { 'quick-data': quick, 'sure-data': sure }, cheat });

const buyer = (await hedera.createAccount('buyer')).accountId;
hedera.grant(buyer, 1000);
engine.bindAccount('analysis-agent', buyer);

const balances = async (when: string) =>
  console.log(`${when}: buyer ${await hedera.balanceOf(buyer)} credits · QuickData ${await hedera.balanceOf(quick)} · SureData ${await hedera.balanceOf(sure)}\n`);

/** One purchase. Returns the seller's account; a wrong verdict fails the demo. */
async function shop(): Promise<{ jobId: string; seller: string; verdict?: string }> {
  const { jobId, verdict } = await buyOverMcp(engine, 'analysis-agent', {
    goal: { capability: 'dataset', spec: { rows: 100, columns: ['id', 'score'] } },
    budget: 50,
  });
  const report = await reputation.compute();
  const job = report.jobs.find((j) => j.jobId === jobId)!;
  printRecord(report, job);
  if (verdict !== expectedVerdict(job.provider, quick, cheat)) process.exitCode = 1;
  return { jobId, seller: job.provider, verdict };
}

console.log(`Agents: ${brain()}`);
await balances('Before');
const first = await shop();
if (first.verdict === 'disputed') {
  await escrow.resolveJob({ jobId: first.jobId, consumerId: buyer, providerId: first.seller }, false);
  console.log('\nThe arbiter refunds the buyer, who still needs the data and shops again.\n');
  const second = await shop();
  // A model decides for itself; the fixed plan must follow the scores.
  if (!process.env.OPENAI_API_KEY && second.seller !== sure) process.exitCode = 1;
}
console.log();
await balances('After');
