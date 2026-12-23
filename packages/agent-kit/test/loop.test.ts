import { describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { MockLlmClient, OpenAiLlmClient, runAgentLoop, type LlmClient } from '../src/index.js';

/** An MCP client whose only tool, `echo`, fails while `fail` is positive. */
function fakeMcp(fail = 0) {
  const calls: unknown[] = [];
  const mcp = {
    listTools: async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }),
    callTool: async ({ arguments: args }: { arguments: unknown }) => {
      calls.push(args);
      if (fail-- > 0) return { isError: true, content: [{ type: 'text', text: 'nope' }] };
      return { content: [{ type: 'text', text: JSON.stringify(args) }] };
    },
  } as unknown as Client;
  return { mcp, calls };
}
const plan = (n: number, args = {}) =>
  new MockLlmClient({ steps: Array.from({ length: n }, () => ({ toolName: 'echo', arguments: () => args })), finalAnswer: 'ok' });
const base = { systemPrompt: '', goal: '' };

describe('runAgentLoop', () => {
  it('feeds tool errors back so the model can recover', async () => {
    const { mcp } = fakeMcp(2);
    const run = await runAgentLoop({ ...base, mcp, llm: plan(3) });
    expect(run.finalAnswer).toBe('ok');
    expect(run.toolResults.map((t) => t.isError)).toEqual([true, true, false]);
    expect(run.transcript.find((m) => m.role === 'tool')?.content).toBe('{"error":"nope"}');
  });

  it('gives up after repeated errors, and after too many steps', async () => {
    await expect(runAgentLoop({ ...base, mcp: fakeMcp(99).mcp, llm: plan(9) })).rejects.toThrow('3 tool errors in a row');
    await expect(runAgentLoop({ ...base, mcp: fakeMcp().mcp, llm: plan(9), maxSteps: 4 })).rejects.toThrow('exceeded 4 steps');
  });

  it('beforeTool blocks a call; afterTool and truncation shape what the model sees', async () => {
    const blocked = fakeMcp();
    await runAgentLoop({ ...base, mcp: blocked.mcp, llm: plan(1), beforeTool: () => 'too expensive' });
    expect(blocked.calls).toHaveLength(0);

    const run = await runAgentLoop({ ...base, mcp: fakeMcp().mcp, llm: plan(1), afterTool: () => 'x'.repeat(100), maxResultChars: 10 });
    expect(run.transcript.at(-2)?.content).toMatch(/^"x{9}… \[truncated, 102/);
    expect(run.toolResults[0]?.result).toEqual({});
  });

  it('reports unusable arguments instead of calling the tool', async () => {
    const { mcp, calls } = fakeMcp();
    let turn = 0;
    const llm: LlmClient = {
      next: async () => (turn++ ? { content: 'done' } : { toolCall: { name: 'echo', arguments: {}, invalid: 'not JSON' } }),
    };
    await runAgentLoop({ ...base, mcp, llm });
    expect(calls).toHaveLength(0);
  });
});

describe('OpenAiLlmClient resilience', () => {
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] }));
  const client = (responses: Array<() => Response>, bodies: string[] = []) =>
    new OpenAiLlmClient({
      apiKey: 'k',
      retryDelayMs: 1,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return responses.shift()!();
      }) as unknown as typeof fetch,
    });
  const input = { messages: [], tools: [] };

  it('retries 429, 5xx and network errors', async () => {
    const network = () => {
      throw new TypeError('fetch failed');
    };
    const c = client([() => new Response('', { status: 429 }), () => new Response('', { status: 503 }), network, ok]);
    expect(await c.next(input)).toEqual({ content: 'hi' });
  });

  it('does not retry a bad request, and omits an empty tool list', async () => {
    const bodies: string[] = [];
    await expect(client([() => new Response('bad model', { status: 400 })], bodies).next(input)).rejects.toThrow('400');
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!)).not.toHaveProperty('tools');
  });

  it('flags malformed tool arguments', async () => {
    const call = { id: 'x', type: 'function', function: { name: 'echo', arguments: '{oops' } };
    const c = client([() => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [call] } }] }))]);
    expect((await c.next(input)).toolCall?.invalid).toContain('{oops');
  });
});
