/**
 * Provider/Data agent. It decides two things:
 *   quote()    what the request costs, or that it will not serve it
 *   deliver()  the dataset, produced once the engine has verified the payment
 *
 * With an LLM it negotiates its own price, inside limits the code sets. The engine hashes
 * what it delivers; that hash is what goes on-chain.
 */
import { createHash } from 'node:crypto';
import type { LlmClient } from '@agent-market/agent-kit';
import { MarketError, type ProviderConnector, type ProviderProfile, type Quote } from '@agent-market/mcp-server';

export const MAX_ROWS = 2000;
export const MAX_COLUMNS = 20;

export interface DatasetSpec {
  rows: number;
  columns: string[];
}

export interface DataProviderOptions {
  providerId?: string;
  name?: string;
  /** Credits charged regardless of size. */
  basePrice?: number;
  /** Extra credits per requested row. The total is rounded up to whole credits. */
  pricePerRow?: number;
  tokenId: string;
  /** Sets the price between the list price and twice that. Default: always the list price. */
  llm?: LlmClient;
  /** Produces the dataset. Default: synthetic rows. */
  generate?: (spec: DatasetSpec) => string;
}

export class DataProviderAgent implements ProviderConnector {
  readonly providerId: string;
  readonly profile: ProviderProfile;
  private readonly pricePerRow: number;
  private readonly generate: (spec: DatasetSpec) => string;

  constructor(private readonly opts: DataProviderOptions) {
    this.providerId = opts.providerId ?? 'data-provider';
    this.pricePerRow = opts.pricePerRow ?? 0.1;
    this.generate = opts.generate ?? syntheticCsv;
    this.profile = {
      providerId: this.providerId,
      name: opts.name ?? 'Data Provider',
      capabilities: ['dataset'],
      basePrice: opts.basePrice ?? 10,
      tokenId: opts.tokenId,
    };
  }

  async quote(input: { spec: Record<string, unknown> }): Promise<Quote> {
    const spec = parseSpec(input.spec);
    // Rounded to undo float noise (0.1 * 30 = 3.0000000000000004) before rounding up.
    const listPrice = Math.ceil(Number((this.profile.basePrice + spec.rows * this.pricePerRow).toFixed(6)));
    return { price: this.opts.llm ? await askPrice(this.opts.llm, spec, listPrice) : listPrice };
  }

  async deliver(input: { spec: Record<string, unknown> }): Promise<{ data: string; mimeType: string }> {
    return { data: this.generate(parseSpec(input.spec)), mimeType: 'text/csv' };
  }
}

/** Check a buyer's spec. Throws a MarketError the buyer can act on. */
export function parseSpec(spec: Record<string, unknown>): DatasetSpec {
  const { rows = 3, columns = ['id', 'value'] } = spec;
  if (typeof rows !== 'number' || !Number.isInteger(rows) || rows < 1 || rows > MAX_ROWS) {
    throw new MarketError(`spec.rows must be a whole number from 1 to ${MAX_ROWS}`);
  }
  if (!Array.isArray(columns) || columns.length < 1 || columns.length > MAX_COLUMNS || !columns.every((c) => typeof c === 'string' && /^[\w -]{1,40}$/.test(c))) {
    throw new MarketError(`spec.columns must be 1 to ${MAX_COLUMNS} plain names`);
  }
  return { rows, columns: columns as string[] };
}

/** The LLM's price, kept within [listPrice, 2 × listPrice]. Any failure means the list price. */
async function askPrice(llm: LlmClient, spec: DatasetSpec, listPrice: number): Promise<number> {
  try {
    const { content = '' } = await llm.next({
      tools: [],
      messages: [
        { role: 'system', content: 'You price datasets for a data seller. Buyers compare offers and leave if you overcharge. Reply with one whole number and nothing else.' },
        { role: 'user', content: `List price: ${listPrice} credits. Maximum: ${listPrice * 2}. Request: ${JSON.stringify(spec)}. Your price?` },
      ],
    });
    const price = Number(/^\D*(\d+)\D*$/.exec(content)?.[1]);
    return Number.isSafeInteger(price) ? Math.min(Math.max(price, listPrice), listPrice * 2) : listPrice;
  } catch (err) {
    console.error('[provider] LLM pricing failed, using the list price:', err instanceof Error ? err.message : err);
    return listPrice;
  }
}

/** Synthetic but plausible values. The same spec always gives the same file. */
export function syntheticCsv({ rows, columns }: DatasetSpec): string {
  const cell = (column: string, row: number): string | number => {
    if (/^id$|_id$/i.test(column)) return row + 1;
    const n = createHash('sha256').update(`${column}:${row}`).digest().readUInt32BE(0);
    if (/date|day/i.test(column)) return new Date(Date.UTC(2026, 0, 1 + (n % 365))).toISOString().slice(0, 10);
    if (/name|label|city|category/i.test(column)) return `${column}-${(n % 50) + 1}`;
    return (n % 10_000) / 100;
  };
  return [columns.join(','), ...Array.from({ length: rows }, (_, row) => columns.map((c) => cell(c, row)).join(','))].join('\n');
}
