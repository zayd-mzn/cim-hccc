/** Testnet check of the main path: fund → deliver (not paid yet) → accept → paid. */
import { randomUUID } from 'node:crypto';
import { SdkHederaClient } from '../src/sdk-client.js';
import { loadState, nowSecs, sleep } from './env.js';

const s = loadState();
const h = SdkHederaClient.fromEnv(s);
const ref = { jobId: randomUUID(), consumerId: s.consumer.accountId, providerId: s.provider.accountId };
try {
  console.log('fund   ', await h.fundJob({ ...ref, amount: 30, deadline: nowSecs() + 3600, reviewWindow: 600 }));
  console.log('job    ', await h.getJob(ref));
  console.log('deliver', await h.deliverJob(ref, 'ab'.repeat(32)));
  console.log('job    ', await h.getJob(ref));
  console.log('accept ', await h.acceptJob(ref));
  console.log('job    ', await h.getJob(ref));
  await sleep(6000);
  console.log('balances consumer/provider', await h.balanceOf(ref.consumerId), await h.balanceOf(ref.providerId));
} finally {
  h.close();
}
