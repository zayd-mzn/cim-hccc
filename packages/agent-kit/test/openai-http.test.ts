/** The OpenAI client over a real socket: headers, body, and recovery from a rate limit. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { runAgentLoop, type AgentMcpClient } from '../src/loop.js';
import { OpenAiLlmClient } from '../src/openai-llm.js';

it('retries a 429 and gets the tool call', async () => {
  const seen: Array<{ url?: string; auth?: string; body: { model: string; tools: unknown[] } }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      if (seen.length === 1) return res.writeHead(429, { 'retry-after': '0' }).end('{}');
      const call = { id: 'a', type: 'function', function: { name: 'ping', arguments: '{"n":1}' } };
      res.setHeader('content-type', 'application/json').end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const client = new OpenAiLlmClient({ apiKey: 'k', model: 'm', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` });
    const out = await client.next({ messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'ping', description: 'p', parameters: { type: 'object' } }] });
    expect(out.toolCall).toMatchObject({ name: 'ping', arguments: { n: 1 } });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ url: '/v1/chat/completions', auth: 'Bearer k', body: { model: 'm', tools: [{}] } });
  } finally {
    server.close();
  }
});

it("sends Gemini's thought signature back with the tool call it came with", async () => {
  const signature = { google: { thought_signature: 'abc' } };
  const call = { id: 'a', type: 'function', function: { name: 'ping', arguments: '{}' }, extra_content: signature };
  const bodies: Array<{ messages: Array<{ tool_calls?: unknown[] }> }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    const message = bodies.length === 1 ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: 'done' };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  }) as typeof fetch;
  const mcp = {
    listTools: async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }),
    callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  } as unknown as AgentMcpClient;
  await runAgentLoop({ llm: new OpenAiLlmClient({ apiKey: 'k', fetchImpl }), mcp, systemPrompt: 's', goal: 'g' });
  expect(bodies[1]!.messages.find((m) => m.tool_calls)?.tool_calls).toMatchObject([{ extra_content: signature }]);
});

it('waits as long as the error message asks', async () => {
  const at: number[] = [];
  const fetchImpl = (async () => {
    at.push(Date.now());
    return at.length === 1
      ? new Response('{"error":{"message":"Quota exceeded. Please retry in 0.3s."}}', { status: 429 })
      : new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  }) as typeof fetch;
  await new OpenAiLlmClient({ apiKey: 'k', fetchImpl, retryDelayMs: 1 }).next({ messages: [], tools: [] });
  expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(300);
});
