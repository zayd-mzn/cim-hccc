import { describe, expect, it, vi } from 'vitest';
import type { LlmClient } from '@agent-market/agent-kit';
import { DataProviderAgent, syntheticCsv } from '../src/data-provider.js';

const quote = async (spec: Record<string, unknown>, llm?: LlmClient) => (await new DataProviderAgent({ tokenId: 't', llm }).quote({ spec })).price;
const says = (content: string): LlmClient => ({ next: async () => ({ content }) });

describe('DataProviderAgent', () => {
  it('quotes whole credits, rounded up', async () => {
    expect(await quote({ rows: 55 })).toBe(16);
    expect(await quote({ rows: 30 })).toBe(13);
    expect(await quote({ rows: 100 })).toBe(20);
  });

  it.each([{ rows: 0 }, { rows: 1.5 }, { rows: 1e9 }, { rows: '5' }, { columns: [] }, { columns: ['a,b'] }, { columns: 'id' }])(
    'refuses %j',
    async (spec) => {
      await expect(quote(spec)).rejects.toThrow(/spec\./);
    },
  );

  it('keeps an LLM price within limits', async () => {
    expect(await quote({ rows: 100 }, says('25'))).toBe(25);
    expect(await quote({ rows: 100 }, says('1'))).toBe(20);
    expect(await quote({ rows: 100 }, says('999999'))).toBe(40);
    expect(await quote({ rows: 100 }, says('between 20 and 30'))).toBe(20);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await quote({ rows: 100 }, { next: async () => Promise.reject(new Error('down')) })).toBe(20);
  });

  it('generates the requested shape, repeatably', () => {
    const spec = { rows: 4, columns: ['id', 'score', 'date'] };
    const lines = syntheticCsv(spec).split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[1]).toMatch(/^1,\d+(\.\d+)?,2026-\d\d-\d\d$/);
    expect(syntheticCsv(spec)).toBe(syntheticCsv(spec));
  });
});
