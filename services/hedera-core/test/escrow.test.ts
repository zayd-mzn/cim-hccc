import { describe, expect, it } from 'vitest';
import { InMemoryHederaClient } from '../src/in-memory-client.js';
import { InMemoryEscrowClient } from '../src/in-memory-escrow.js';
import { jobRef } from '../src/escrow.js';

const HASH = 'ab'.repeat(32);

async function setup() {
  const h = new InMemoryHederaClient();
  await h.createToken();
  const c = (await h.createAccount('c')).accountId;
  const p = (await h.createAccount('p')).accountId;
  h.grant(c, 100);
  let t = 1000;
  const e = new InMemoryEscrowClient(h, () => t);
  const ref = { jobId: 'j', consumerId: c, providerId: p };
  const fund = (amount = 40) => e.fundJob({ ...ref, amount, deadline: 2000, reviewWindow: 100 });
  const status = async () => (await e.getJob(ref)).status;
  return { h, e, c, p, ref, fund, status, tick: (n: number) => { t = n; } };
}

describe('InMemoryEscrowClient (mirrors AgentEscrow.sol)', () => {
  it('pays only once the consumer accepts', async () => {
    const { h, e, c, p, ref, fund, status } = await setup();
    await fund();
    expect(await h.balanceOf(c)).toBe(60);
    await e.deliverJob(ref, HASH);
    expect(await status()).toBe('Delivered');
    expect(await h.balanceOf(p)).toBe(0);
    await e.acceptJob(ref);
    expect(await h.balanceOf(p)).toBe(40);
    expect(e.events.map((x) => x.kind)).toEqual(['JobFunded', 'JobDelivered', 'JobReleased']);
  });

  it('lets the provider claim after a silent review window', async () => {
    const { h, e, p, ref, fund, tick } = await setup();
    await fund();
    await e.deliverJob(ref, HASH);
    await expect(e.claimJob(ref)).rejects.toThrow('review not over');
    tick(1101);
    await e.claimJob(ref);
    expect(await h.balanceOf(p)).toBe(40);
  });

  it('refunds only after the deadline and never double-pays', async () => {
    const { h, e, c, ref, fund, tick } = await setup();
    await fund();
    await expect(e.refundJob(ref)).rejects.toThrow('deadline not passed');
    tick(2001);
    await expect(e.deliverJob(ref, HASH)).rejects.toThrow('deadline passed');
    await e.refundJob(ref);
    expect(await h.balanceOf(c)).toBe(100);
    await expect(e.refundJob(ref)).rejects.toThrow('not held');
  });

  it('settles disputes either way', async () => {
    for (const payProvider of [true, false]) {
      const { h, e, c, p, ref, fund } = await setup();
      await fund();
      await e.deliverJob(ref, HASH);
      await e.disputeJob(ref, HASH);
      await expect(e.acceptJob(ref)).rejects.toThrow('not delivered');
      await e.resolveJob(ref, payProvider);
      expect(await h.balanceOf(payProvider ? p : c)).toBe(payProvider ? 40 : 100);
    }
  });

  it('keeps consumers with the same jobId apart', async () => {
    const { h, e, ref, fund, status } = await setup();
    const squatter = (await h.createAccount('x')).accountId;
    h.grant(squatter, 1);
    await e.fundJob({ ...ref, consumerId: squatter, amount: 1, deadline: 2000, reviewWindow: 100 });
    await fund();
    expect(await status()).toBe('Held');
  });

  it('refuses fractional, zero and negative amounts', async () => {
    const { fund, h, c, p } = await setup();
    for (const bad of [15.5, 0, -3, NaN]) await expect(fund(bad)).rejects.toThrow(/whole number/);
    await expect(h.transferToken(c, p, 0.5)).rejects.toThrow(/whole number/);
  });

  it('jobRef is a stable bytes32 hex', () => {
    expect(jobRef('x')).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
