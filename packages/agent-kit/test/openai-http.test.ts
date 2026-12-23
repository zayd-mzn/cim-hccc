/** The OpenAI client over a real socket: headers, body, and recovery from a rate limit. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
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
