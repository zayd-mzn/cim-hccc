import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contentHash, sha256Hex } from '@agent-market/protocol';
import { PaymentPayloadSchema, decodeHeader, encodeHeader } from '@agent-market/x402';
import { MAX_SPEC_BYTES } from '../src/engine.js';
import { createInMemoryEngine } from '../src/factories.js';
import { FileMarketStore } from '../src/store.js';
import { market } from './market.js';

const ALL_STEPS = ['request', 'offer', 'accept', 'pay', 'deliver', 'confirm'];
const c1 = (jobId: string) => ({ consumerAgentId: 'c1', jobId });

describe('a job', () => {
  it('pays the provider only once the consumer accepts, and logs every signed step', async () => {
    const m = await market();
    const jobId = await m.paid();
    const delivery = await m.engine.getDelivery(c1(jobId));
    expect(delivery).toMatchObject({ status: 'delivered', data: 'id\n1', resultHash: sha256Hex('id\n1') });
    expect([await m.balance('c1'), await m.balance('p1')]).toEqual([975, 0]);

    await m.engine.confirmDelivery({ ...c1(jobId), accept: true });
    expect([await m.balance('c1'), await m.balance('p1')]).toEqual([975, 25]);
    expect(m.logged(jobId)).toEqual(ALL_STEPS);
    for (const { record } of m.hedera.hcsLog.jobHistory(jobId)) {
      expect(record.contentHash).toBe(contentHash(record.message));
      expect(await m.hedera.verifyMessage(record.message)).toBe(true);
    }
    const report = await m.reputation.compute();
    expect(report.anomalies).toEqual([]);
    expect(report.providers[0]).toMatchObject({ completed: 1, volume: 25 });
  });

  it('freezes the funds on a dispute, then follows the arbiter', async () => {
    const m = await market();
    const jobId = await m.paid();
    await m.engine.getDelivery(c1(jobId));
    await expect(m.engine.confirmDelivery({ ...c1(jobId), accept: false })).rejects.toThrow('needs a reason');
    await m.engine.confirmDelivery({ ...c1(jobId), accept: false, reason: 'wrong columns' });
    expect(await m.balance('p1')).toBe(0);

    const ref = { jobId, consumerId: m.accounts.c1!, providerId: m.accounts.p1! };
    await m.escrow.resolveJob(ref, false);
    expect(await m.engine.jobStatus('c1', jobId)).toMatchObject({ status: 'refunded' });
    expect(await m.balance('c1')).toBe(1000);
  });

  it('pays the provider if the consumer stays silent', async () => {
    const m = await market();
    const jobId = await m.paid();
    await m.engine.getDelivery(c1(jobId));
    expect(await m.engine.settleDue()).toBe(0);
    await expect(m.engine.claimPayment({ providerAgentId: 'p1', jobId })).rejects.toThrow('can still review');
    m.advance(601);
    expect(await m.engine.settleDue()).toBe(1);
    expect(await m.balance('p1')).toBe(25);
  });

  it('refunds a dispute the arbiter ignored, not before', async () => {
    const m = await market();
    const jobId = await m.paid();
    await m.engine.getDelivery(c1(jobId));
    await m.engine.confirmDelivery({ ...c1(jobId), accept: false, reason: 'bad' });
    await expect(m.engine.refundJob(c1(jobId))).rejects.toThrow('arbiter can still decide');
    m.advance(7 * 86_400 + 1);
    await m.engine.refundJob(c1(jobId));
    expect(await m.balance('c1')).toBe(1000);
  });

  it('never publishes a verdict the consumer did not give', async () => {
    const m = await market();
    const dispute = (jobId: string) => m.engine.confirmDelivery({ ...c1(jobId), accept: false, reason: 'bad' });
    const jobId = await m.paid();
    await m.engine.getDelivery(c1(jobId));
    m.advance(601);
    await expect(dispute(jobId)).rejects.toThrow('review window is over');
    // The provider claims directly on the contract, behind the engine's back.
    await m.escrow.claimJob({ jobId, consumerId: m.accounts.c1!, providerId: m.accounts.p1! });
    await expect(dispute(jobId)).rejects.toThrow('already released');
    expect(m.logged(jobId)).not.toContain('confirm');
  });

  it('refunds only after the deadline, and never after a delivery', async () => {
    const m = await market({ connector: { deliver: async () => null } });
    const jobId = await m.paid();
    expect(await m.engine.getDelivery(c1(jobId))).toMatchObject({ status: 'pending' });
    await expect(m.engine.refundJob(c1(jobId))).rejects.toThrow('can still deliver');
    m.advance(601);
    await m.engine.refundJob(c1(jobId));
    expect(await m.balance('c1')).toBe(1000);

    const ok = await market();
    const delivered = await ok.paid();
    await ok.engine.getDelivery(c1(delivered));
    ok.advance(10_000);
    await expect(ok.engine.refundJob(c1(delivered))).rejects.toThrow('not refundable');
  });

  it('explains a late delivery and an expired offer', async () => {
    const m = await market();
    const late = await m.paid();
    const unpaid = await m.request();
    m.advance(601);
    await expect(m.engine.getDelivery(c1(late))).rejects.toThrow('deadline has passed');
    await expect(m.engine.payForJob(c1(unpaid))).rejects.toThrow('expired');
  });
});

describe('authorisation', () => {
  it('nobody can act on a job that is not theirs', async () => {
    const m = await market();
    const jobId = await m.paid();
    const c2 = { consumerAgentId: 'c2', jobId };
    for (const attempt of [
      () => m.engine.payForJob(c2),
      () => m.engine.getDelivery(c2),
      () => m.engine.confirmDelivery({ ...c2, accept: true }),
      () => m.engine.refundJob(c2),
      () => m.engine.jobStatus('c2', jobId),
      () => m.engine.logDecision({ agentId: 'c2', jobId, rationale: 'x' }),
      () => m.engine.submitDelivery({ providerAgentId: 'c2', jobId, data: 'x' }),
    ]) {
      await expect(attempt()).rejects.toThrow(`unknown job ${jobId}`);
    }
    await expect(m.engine.submitDelivery({ providerAgentId: 'c1', jobId, data: 'x' })).rejects.toThrow('only the provider');
    expect(await m.balance('c2')).toBe(1000);
  });

  it('an agent id can be resumed only with its secret', async () => {
    const m = await market();
    const { agentSecret, accountId } = await m.engine.registerAgent({ agentId: 'ext', initialGrant: 500 });
    await expect(m.engine.registerAgent({ agentId: 'ext' })).rejects.toThrow('taken');
    await expect(m.engine.registerAgent({ agentId: 'ext', agentSecret: 'guess' })).rejects.toThrow('taken');
    await expect(m.engine.registerAgent({ agentId: 'c1', agentSecret: 'guess' })).rejects.toThrow('taken');
    const again = await m.engine.registerAgent({ agentId: 'ext', agentSecret, initialGrant: 500 });
    expect(again.accountId).toBe(accountId);
    expect(await m.hedera.balanceOf(accountId)).toBe(500);
  });
});

describe('bad quotes and oversized input leave no trace', () => {
  it.each([15.5, 0, -1, Number.NaN])('price %s', async (price) => {
    const m = await market({ connector: { quote: async () => ({ price }) } });
    await expect(m.request()).rejects.toThrow('whole credits');
    expect(m.hedera.hcsLog.history(m.topicId)).toHaveLength(0);
  });

  it('spec size and unknown capability', async () => {
    const m = await market();
    const base = { consumerAgentId: 'c1', providerId: 'p1', capability: 'dataset' };
    await expect(m.engine.requestService({ ...base, spec: { x: 'a'.repeat(MAX_SPEC_BYTES) } })).rejects.toThrow('larger');
    await expect(m.engine.requestService({ ...base, capability: 'magic', spec: {} })).rejects.toThrow('does not offer');
  });
});

describe('recovery', () => {
  it('concurrent and repeated payments cost the price once', async () => {
    const m = await market();
    const jobId = await m.request();
    await Promise.all([1, 2, 3].map(() => m.engine.payForJob(c1(jobId))));
    await m.engine.payForJob(c1(jobId));
    expect(await m.balance('c1')).toBe(975);
    expect(m.logged(jobId)).toEqual(ALL_STEPS.slice(0, 4));
  });

  // Break each external call once, both before it takes effect and after (a lost response).
  const calls = ['hedera.submitHcsMessage', 'hedera.signMessage', 'escrow.fundJob', 'escrow.deliverJob', 'escrow.acceptJob', 'escrow.getJob'];
  it.each(calls.flatMap((c) => [[c, 'before'], [c, 'after']]))('survives %s failing %s it takes effect', async (call, when) => {
    let failures = 0;
    for (let nth = 0; nth < 12; nth += 1) {
      const m = await market();
      const jobId = await m.request();
      const [owner, method] = call!.split('.') as ['hedera' | 'escrow', string];
      const target = m[owner] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const original = target[method]!.bind(target);
      let count = 0;
      target[method] = async (...args) => {
        const fail = count++ === nth;
        if (fail && when === 'before') throw new Error('injected');
        const result = await original(...args);
        if (fail) throw new Error('injected');
        return result;
      };
      const retry = async (step: () => Promise<unknown>) => {
        try {
          await step();
        } catch (err) {
          expect((err as Error).message).toBe('injected');
          failures += 1;
          await step();
        }
      };
      await retry(() => m.engine.payForJob(c1(jobId)));
      await retry(() => m.engine.getDelivery(c1(jobId)));
      await retry(() => m.engine.confirmDelivery({ ...c1(jobId), accept: true }));

      expect([await m.balance('c1'), await m.balance('p1')]).toEqual([975, 25]);
      expect(m.engine.getJob(jobId)?.status).toBe('released');
      expect((await m.reputation.compute()).providers[0]).toMatchObject({ completed: 1 });
      if (count <= nth) break; // every call has been broken once
    }
    expect(failures).toBeGreaterThan(0);
  });

  it('a payment that crashed half-way can be refunded', async () => {
    const m = await market();
    const jobId = await m.request();
    m.payment.verify = async () => 'broken';
    await expect(m.engine.payForJob(c1(jobId))).rejects.toThrow('broken');
    m.advance(601);
    await m.engine.refundJob(c1(jobId));
    expect(await m.balance('c1')).toBe(1000);
  });

  it('a restarted server continues a paid job from disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'market-'));
    try {
      const path = join(dir, 'market.json');
      const store = new FileMarketStore(path);
      const m = await market({ store });
      const { agentSecret } = await m.engine.registerAgent({ agentId: 'ext' });
      const jobId = await m.paid();
      expect(statSync(path).mode & 0o777).toBe(0o600);

      expect(() => new FileMarketStore(path)).toThrow(/in use by process/);
      store.close();
      writeFileSync(`${path}.lock`, String(process.pid)); // left by a crashed server that had our process id
      const { MarketplaceEngine } = await import('../src/engine.js');
      const restarted = new MarketplaceEngine({
        hedera: m.hedera,
        payment: m.payment,
        topicId: m.topicId,
        tokenId: m.tokenId,
        store: new FileMarketStore(path),
      });
      restarted.connectProvider(m.engine.registry.get('p1')!, { quote: async () => ({ price: 1 }), deliver: async () => ({ data: 'ok' }) });
      expect(await restarted.getDelivery(c1(jobId))).toMatchObject({ data: 'ok' });
      await restarted.confirmDelivery({ ...c1(jobId), accept: true });
      expect(await m.balance('p1')).toBe(25);
      await expect(restarted.registerAgent({ agentId: 'ext' })).rejects.toThrow('taken');
      await restarted.registerAgent({ agentId: 'ext', agentSecret });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('x402 gateway', () => {
  it('rejects tampered, malformed and reused proofs', async () => {
    const m = await market();
    const a = m.engine.getJob(await m.paid())!;
    const b = m.engine.getJob(await m.request())!;
    expect(await m.payment.verify(a.terms, a.proof!)).toBeNull();
    expect(await m.payment.verify(b.terms, a.proof!)).toEqual(expect.any(String));
    expect(await m.payment.verify(a.terms, { ...a.proof!, x402: 'junk' })).toMatch(/malformed/);

    const decoded = decodeHeader(a.proof!.x402, PaymentPayloadSchema);
    decoded.payload.payMessage.toAgent = '0.0.1';
    expect(await m.payment.verify(a.terms, { ...a.proof!, x402: encodeHeader(decoded) })).toMatch(/provider/);
  });
});

describe('discovery', () => {
  it('ranks a proven provider above a newcomer and survives a reputation outage', async () => {
    const m = await market();
    const { accountId } = await m.hedera.createAccount('new');
    m.engine.bindAccount('new', accountId);
    m.engine.connectProvider(
      { providerId: 'new', name: 'New', capabilities: ['dataset'], basePrice: 1, tokenId: m.tokenId },
      { quote: async () => ({ price: 1 }), deliver: async () => null },
    );
    expect((await m.engine.discoverProviders('DATASET')).map((p) => p.providerId)).toEqual(['new', 'p1']);
    const jobId = await m.paid();
    await m.engine.getDelivery(c1(jobId));
    await m.engine.confirmDelivery({ ...c1(jobId), accept: true });
    expect((await m.engine.discoverProviders('dataset')).map((p) => p.providerId)).toEqual(['p1', 'new']);

    m.advance(60);
    m.reputation.compute = async () => Promise.reject(new Error('mirror down'));
    expect(await m.engine.discoverProviders('dataset')).toHaveLength(2);
  });

  it('starts empty', async () => {
    const { engine } = await createInMemoryEngine();
    expect(await engine.discoverProviders('dataset')).toEqual([]);
  });
});
