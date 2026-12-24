/** Does a delivery match what was ordered? Decided by code: an LLM can be talked into anything. */
import { sha256Hex } from '@agent-market/protocol';

export interface DeliveryCheck {
  ok: boolean;
  problems: string[];
}

export function checkDelivery(
  delivery: { data: string; mimeType: string; resultHash: string },
  spec: Record<string, unknown>,
): DeliveryCheck {
  const problems: string[] = [];
  if (sha256Hex(delivery.data) !== delivery.resultHash) problems.push('data does not match the hash committed on-chain');
  if (delivery.data.trim() === '') problems.push('data is empty');

  if (spec.rows !== undefined || spec.columns !== undefined) {
    if (delivery.mimeType !== 'text/csv') {
      problems.push(`expected CSV, got ${delivery.mimeType}`);
    } else {
      const [header = '', ...rows] = delivery.data.trimEnd().split(/\r?\n/);
      const width = header.split(',').length;
      if (Array.isArray(spec.columns) && header !== spec.columns.join(',')) problems.push(`columns are "${header.slice(0, 200)}"`);
      if (typeof spec.rows === 'number' && rows.length !== spec.rows) problems.push(`${rows.length} rows instead of ${spec.rows}`);
      if (rows.some((r) => r.split(',').length !== width)) problems.push('some rows have missing or extra cells');
    }
  }
  return { ok: problems.length === 0, problems };
}
