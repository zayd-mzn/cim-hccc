/** Two agents that keep their own keys trade through real tool calls. */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { withSigner, type AgentMcpClient } from '@agent-market/agent-kit';
import { LocalSigner } from '@agent-market/hedera-core';
import { MarketplaceEngine } from '../src/engine.js';
import { createMcpServer } from '../src/server.js';
import { MemoryMarketStore } from '../src/store.js';
import { market } from './market.js';

type M = Awaited<ReturnType<typeof market>>;

async function connect(engine: MarketplaceEngine) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ engine }).connect(b);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(a);
  return client;
}
const caller = (mcp: AgentMcpClient) => async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await mcp.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  if (r.isError) throw new Error(r.content[0]!.text);
  return JSON.parse(r.content[0]!.text);
};
async function agent(m: M, agentId: string, maxSpend = 100) {
  const signer = new LocalSigner({ escrowId: m.escrow.escrowAddress, tokenId: m.tokenId, maxSpend });
  const raw = await connect(m.engine);
  const call = caller(withSigner(raw, signer.sign));
  const me = await call('register_agent', { agentId, publicKey: signer.publicKey });
  return { call, raw: caller(raw), signer, me };
}

describe('self-custody', () => {
  it('buyer and seller both sign everything themselves', async () => {
    const m = await market();
    const [seller, buyer] = [await agent(m, 'seller'), await agent(m, 'buyer')];
    expect(buyer.me.custody).toBe('agent');
    await seller.call('offer_service', { name: 'Poems', capabilities: ['poem'], basePrice: 7 });

    const { jobId, status } = await buyer.call('request_service', { providerId: 'seller', capability: 'poem', spec: { about: 'sea' } });
    expect(status).toBe('requested');
    await expect(buyer.call('pay_for_job', { jobId })).rejects.toThrow('not made its offer');
    await expect(buyer.call('make_offer', { jobId })).rejects.toThrow('only the provider');
    expect((await seller.call('list_jobs')).jobs[0]).toMatchObject({ jobId, status: 'requested', spec: { about: 'sea' } });
    await seller.call('make_offer', { jobId, price: 9 });
    expect(await buyer.call('job_status', { jobId })).toMatchObject({ status: 'offered', price: 9, paymentRequired: { amount: 9 } });

    await buyer.call('pay_for_job', { jobId });
    await seller.call('submit_delivery', { jobId, data: 'waves' });
    expect(await buyer.call('get_delivery', { jobId })).toMatchObject({ data: 'waves' });
    await buyer.call('confirm_delivery', { jobId, accept: true });
    await buyer.call('log_decision', { jobId, rationale: 'nice' });

    expect(await m.hedera.balanceOf(seller.me.accountId)).toBe(1009);
    const report = await m.reputation.compute();
    expect(report.anomalies).toEqual([]);
    expect(report.providers.find((p) => p.accountId === seller.me.accountId)).toMatchObject({ completed: 1 });
  });

  it('nothing happens without the signature, and the job recovers', async () => {
    const m = await market();
    const { call, raw, signer, me } = await agent(m, 'buyer');
    const { jobId } = await call('request_service', { providerId: 'p1', capability: 'dataset', spec: {} });

    const first = await raw('pay_for_job', { jobId });
    expect(first).toMatchObject({ status: 'signature_required', request: { kind: 'message', message: { type: 'accept' } } });
    await expect(raw('submit_signature', { requestId: first.request.requestId, signature: 'ab'.repeat(64) })).rejects.toThrow('does not match');
    await expect(raw('submit_signature', { requestId: 'guess', signature: 'ab' })).rejects.toThrow('no such');
    await expect(raw('refund_job', { jobId })).rejects.toThrow('waiting for your signature');
    expect(await m.hedera.balanceOf(me.accountId)).toBe(1000);

    // Answer the first request, then walk away from the second: the payment itself.
    const signature = await signer.sign(first.request, { tool: 'pay_for_job', args: { jobId } });
    const second = await raw('submit_signature', { requestId: first.request.requestId, signature });
    expect(second.request.kind).toBe('transaction');
    const desk = m.engine.desk('buyer')! as unknown as { pending: { resolve: (s: string) => void } };
    desk.pending.resolve('00'.repeat(64)); // the network rejects a bad signature too
    await new Promise((r) => setTimeout(r, 10));
    expect(await m.hedera.balanceOf(me.accountId)).toBe(1000);
    await call('pay_for_job', { jobId });
    expect(await m.hedera.balanceOf(me.accountId)).toBe(975);
  });

  it('an unanswered request expires and frees the job', async () => {
    const m = await market();
    const engine = new MarketplaceEngine({ hedera: m.hedera, payment: m.payment, topicId: m.topicId, tokenId: m.tokenId, signatureTimeoutMs: 30 });
    const signer = new LocalSigner({ escrowId: '', tokenId: '', maxSpend: 0 });
    await engine.registerAgent({ agentId: 'idle', publicKey: signer.publicKey });
    const desk = engine.desk('idle')!;
    const { accountId } = engine.identity('idle');
    const progress = await desk.run(() => m.escrow.refundJob({ jobId: 'j', consumerId: accountId, providerId: '0.0.1' }));
    expect(progress.done).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(await desk.run(async () => 'free')).toEqual({ done: true, result: 'free' });
    // Nobody else's action can make the agent's signer pop up.
    await expect(m.escrow.refundJob({ jobId: 'j', consumerId: accountId, providerId: '0.0.1' })).rejects.toThrow('not taking part');
  });

  it('survives a server restart: the agent resumes and still signs for itself', async () => {
    const store = new MemoryMarketStore();
    const m = await market({ store });
    const { call, signer } = await agent(m, 'buyer');
    const { jobId } = await call('request_service', { providerId: 'p1', capability: 'dataset', spec: {} });
    const { agentSecret } = (await m.engine.registerAgent({ agentId: 'other', publicKey: new LocalSigner({ escrowId: '', tokenId: '', maxSpend: 0 }).publicKey })) as { agentSecret: string };

    const restarted = new MarketplaceEngine({ hedera: m.hedera, payment: m.payment, topicId: m.topicId, tokenId: m.tokenId, store });
    const other = caller(await connect(restarted));
    expect(await other('register_agent', { agentId: 'other', agentSecret })).toMatchObject({ custody: 'agent' });
    const progress = await restarted.desk('buyer')!.run(() => restarted.payForJob({ consumerAgentId: 'buyer', jobId }));
    expect(progress).toMatchObject({ done: false, request: { kind: 'message' } });
    expect(await signer.sign((progress as { request: never }).request, { tool: 'pay_for_job', args: { jobId } })).toMatch(/^[0-9a-f]+$/);
  });

  it('rejects a malformed public key without creating an account', async () => {
    const m = await market();
    await expect(m.engine.registerAgent({ agentId: 'bad', publicKey: '0xzz' })).rejects.toThrow('raw public key');
    expect(m.engine.hasAccount('bad')).toBe(false);
  });
});
