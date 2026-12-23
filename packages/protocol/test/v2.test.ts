import { describe, expect, it } from 'vitest';
import {
  buildConfirm,
  buildDecision,
  buildOffer,
  buildPay,
  buildRequest,
  contentHash,
  isDecisionRecord,
  safeParseAgentMessage,
  toHcsRecord,
} from '../src/index.js';

const id = { jobId: '11111111-1111-1111-1111-111111111111', fromAgent: '0.0.1', toAgent: '0.0.2', timestamp: '2026-01-01T00:00:00.000Z' };
const offer = { price: 5, tokenId: 't', contractAddress: 'c', expiresAt: '2026-01-01T00:01:00.000Z' };
const valid = (m: unknown) => safeParseAgentMessage(m).success;

describe('protocol v2', () => {
  it('accepts v1 offers and v2 terms, and only whole credits', () => {
    expect(valid(buildOffer(id, offer))).toBe(true);
    expect(valid(buildOffer(id, { ...offer, deliverBy: '2026-01-01T00:10:00.000Z', reviewWindow: 600 }))).toBe(true);
    for (const price of [15.5, 0, -1, Number.POSITIVE_INFINITY]) expect(valid(buildOffer(id, { ...offer, price }))).toBe(false);
    expect(valid(buildPay(id, { amount: 0.1, txId: 't', contractJobRef: 'r' }))).toBe(false);
  });

  it('validates verdicts and keeps decisions out of the handshake', () => {
    expect(valid(buildConfirm(id, { resultHash: 'h', verdict: 'accepted' }))).toBe(true);
    expect(valid(buildConfirm(id, { resultHash: 'h', verdict: 'maybe' as 'accepted' }))).toBe(false);
    const decision = buildDecision(id, { rationale: 'cheapest' });
    expect(decision.toAgent).toBe(id.fromAgent);
    expect(isDecisionRecord(decision)).toBe(true);
    expect(toHcsRecord(decision).v).toBe(2);
  });

  it('hashes a "__proto__" key instead of dropping it', () => {
    const plain = buildRequest(id, { capability: 'd', spec: {} });
    const sneaky = buildRequest(id, { capability: 'd', spec: JSON.parse('{"__proto__":{"x":1}}') });
    expect(contentHash(sneaky)).not.toBe(contentHash(plain));
  });
});
