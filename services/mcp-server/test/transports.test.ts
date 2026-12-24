/** The real transports: agents that know nothing but MCP. */
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { sha256Hex } from '@agent-market/protocol';
import { createHttpHost, type HttpHostOptions } from '../src/http.js';
import { market } from './market.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function agent(transport: unknown) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(transport as Transport);
  cleanup.push(() => client.close());
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    const text = res.content[0]!.text;
    if (res.isError) throw new Error(text);
    return JSON.parse(text);
  };
}

async function host(opts: Partial<HttpHostOptions> = {}) {
  const m = await market();
  const server = createHttpHost({ engine: m.engine, ...opts });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => (server.close(r), server.closeAllConnections())));
  const port = (server.address() as AddressInfo).port;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  return { ...m, port, url, connect: () => agent(new StreamableHTTPClientTransport(url)) };
}

describe('HTTP', () => {
  it('two external agents trade with each other', async () => {
    const { connect } = await host();
    const [seller, buyer] = [await connect(), await connect()];
    await expect(buyer('list_jobs')).rejects.toThrow('register_agent first');
    await seller('register_agent', { agentId: 'seller' });
    await buyer('register_agent', { agentId: 'buyer' });
    await seller('offer_service', { name: 'Poems', capabilities: ['poem'], basePrice: 7 });

    const { providers } = await buyer('discover_providers', { capability: 'poem' });
    expect(providers).toMatchObject([{ providerId: 'seller', reputation: { score: null } }]);
    const { jobId, paymentRequired } = await buyer('request_service', { providerId: 'seller', capability: 'poem', spec: {} });
    expect(paymentRequired.amount).toBe(7);
    await buyer('pay_for_job', { jobId });
    expect(await buyer('get_delivery', { jobId })).toMatchObject({ status: 'pending' });

    expect((await seller('list_jobs')).jobs).toMatchObject([{ jobId, role: 'provider', status: 'paid' }]);
    await seller('submit_delivery', { jobId, data: 'roses are red' });
    const delivery = await buyer('get_delivery', { jobId });
    expect(sha256Hex(delivery.data)).toBe(delivery.resultHash);
    await expect(seller('confirm_delivery', { jobId, accept: true })).rejects.toThrow('only the consumer');
    expect(await buyer('confirm_delivery', { jobId, accept: true })).toEqual({ status: 'released' });
    expect((await buyer('discover_providers', { capability: 'poem' })).providers[0].reputation.completed).toBe(1);
  });

  it('a session cannot switch or steal an identity', async () => {
    const { connect } = await host();
    const [a, b] = [await connect(), await connect()];
    const { agentSecret } = await a('register_agent', { agentId: 'alice' });
    await expect(a('register_agent', { agentId: 'other' })).rejects.toThrow('already belongs');
    await expect(b('register_agent', { agentId: 'alice' })).rejects.toThrow('taken');
    expect(await b('register_agent', { agentId: 'alice', agentSecret })).toMatchObject({ agentId: 'alice' });
  });

  it('limits how fast one session can call', async () => {
    const { connect } = await host({ maxPerMinute: 5 });
    const a = await connect();
    await expect(Promise.all(Array.from({ length: 6 }, () => a('discover_providers', { capability: 'x' })))).rejects.toThrow(/too many requests/);
  });

  it('hides internal errors', async () => {
    const { connect, engine } = await host();
    const a = await connect();
    engine.discoverProviders = async () => Promise.reject(new Error('secret path /home/x'));
    await expect(a('discover_providers', { capability: 'x' })).rejects.toThrow(/^internal error/);
  });

  const raw = (port: number, headers: Record<string, string>, body = '{}') =>
    new Promise<number>((done, reject) => {
      const req = request({ port, host: '127.0.0.1', path: '/mcp', method: 'POST', headers }, (res) => {
        res.resume();
        done(res.statusCode!);
      });
      req.on('error', reject);
      req.end(body);
    });

  it('rejects foreign hosts, browser origins, missing tokens and huge bodies', async () => {
    const open = await host();
    expect(await raw(open.port, { host: 'evil.example' })).toBe(403);
    expect(await raw(open.port, { origin: 'https://evil.example' })).toBe(403);
    expect(await raw(open.port, { origin: 'null' })).toBe(403);
    expect(await raw(open.port, { 'mcp-session-id': 'guess' })).toBe(404);
    expect(await raw(open.port, {}, 'not json')).toBe(400);
    expect(await raw(open.port, {}, 'x'.repeat(700_000))).toBe(413);

    const locked = await host({ authToken: 's3cret' });
    expect(await raw(locked.port, {})).toBe(401);
    expect(await raw(locked.port, { authorization: 'Bearer nope' })).toBe(401);
    expect(await raw(locked.port, { authorization: 'Bearer s3cret' })).toBe(400); // past auth: not an initialize
  });
});

describe('stdio', () => {
  it('a spawned server completes a purchase', async () => {
    const call = await agent(
      new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', resolve(import.meta.dirname, '../src/stdio.ts')],
        cwd: resolve(import.meta.dirname, '../../..'),
        stderr: 'ignore',
      }),
    );
    await call('register_agent', { agentId: 'external' });
    const { providers } = await call('discover_providers', { capability: 'dataset' });
    const { jobId } = await call('request_service', { providerId: providers[0].providerId, capability: 'dataset', spec: { rows: 5 } });
    await call('pay_for_job', { jobId });
    const delivery = await call('get_delivery', { jobId });
    expect(delivery.data.split('\n')).toHaveLength(6);
    expect(sha256Hex(delivery.data)).toBe(delivery.resultHash);
    expect(await call('confirm_delivery', { jobId, accept: true })).toEqual({ status: 'released' });
  }, 30_000);
});
