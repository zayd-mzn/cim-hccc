/** Testnet check of the failure paths: refund after the deadline, and an arbitrated dispute. */
import { randomUUID } from 'node:crypto';
import { SdkHederaClient } from '../src/sdk-client.js';
import { expectRejected, loadState, nowSecs, sleep, withArbiter } from './env.js';

const s = withArbiter(loadState());
const h = SdkHederaClient.fromEnv(s);
const parties = { consumerId: s.consumer.accountId, providerId: s.provider.accountId };
try {
  const late = { jobId: randomUUID(), ...parties };
  await h.fundJob({ ...late, amount: 20, deadline: nowSecs() + 25, reviewWindow: 600 });
  await expectRejected('early refund', () => h.refundJob(late));
  await sleep(35_000);
  await expectRejected('late delivery', () => h.deliverJob(late, 'ab'.repeat(32)));
  await h.refundJob(late);
  console.log('refunded; status', (await h.getJob(late)).status);

  const bad = { jobId: randomUUID(), ...parties };
  await h.fundJob({ ...bad, amount: 20, deadline: nowSecs() + 600, reviewWindow: 600 });
  await h.deliverJob(bad, 'cd'.repeat(32));
  await h.disputeJob(bad, 'ef'.repeat(32));
  await expectRejected('claim while disputed', () => h.claimJob(bad));
  await h.resolveJob(bad, false);
  console.log('dispute resolved for the consumer; status', (await h.getJob(bad)).status);
} finally {
  h.close();
}
