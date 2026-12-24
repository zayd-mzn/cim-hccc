/**
 * Settle a disputed job as the arbiter.
 *
 *   pnpm arbitrate <jobId> <consumerId> <providerId> provider|consumer
 *
 * The arbiter's key comes from ARBITER_KEY (DER) or .hedera-arbiter.json.
 */
import { SdkHederaClient } from '../src/sdk-client.js';
import { loadState, withArbiter } from './env.js';

const [jobId, consumerId, providerId, winner] = process.argv.slice(2).filter((a) => a !== '--');
if (!jobId || !consumerId || !providerId || (winner !== 'provider' && winner !== 'consumer')) {
  console.error('usage: pnpm arbitrate <jobId> <consumerId> <providerId> provider|consumer');
  process.exit(2);
}

const h = SdkHederaClient.fromEnv(withArbiter(loadState()));
try {
  const ref = { jobId, consumerId, providerId };
  const job = await h.getJob(ref);
  console.log(`job ${jobId}: ${job.status}, ${job.amount} credits in escrow`);
  if (job.status !== 'Disputed') throw new Error(`job is ${job.status}, not Disputed`);
  if (job.provider !== providerId) throw new Error(`the job's provider is ${job.provider}`);
  const { txId } = await h.resolveJob(ref, winner === 'provider');
  console.log(`${job.amount} credits → ${winner} (tx ${txId})`);
} finally {
  h.close();
}
