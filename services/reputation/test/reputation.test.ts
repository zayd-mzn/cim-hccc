import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { InMemoryHederaClient } from '@agent-market/hedera-core';
import {
  buildAccept,
  buildConfirm,
  buildDeliver,
  buildOffer,
  buildPay,
  buildRequest,
  contractJobRef,
  toHcsRecord,
  type AgentMessage,
} from '@agent-market/protocol';
import {
  MirrorNodeClient,
  ReputationEngine,
  TopicReader,
  computeReputation,
  decodeEscrowLog,
  eventTopic,
  hcsLogSource,
  verifyWithKey,
  type AccountKey,
  type EscrowEvent,
  type TopicEntry,
} from '../src/index.js';

const T0 = Date.parse('2026-11-13T10:00:00Z');
const C = '0.0.100';
const P_FAST = '0.0.200';
const P_SLOW = '0.0.300';

/** Builds a topic the way the Mirror Node serves it, with chosen consensus times. */
class Topic {
  entries: TopicEntry[] = [];
  private seq = 0;
  push(message: AgentMessage, atMs: number, mutate?: (r: ReturnType<typeof toHcsRecord>) => void): void {
    const record = toHcsRecord({ ...message, signature: 'sig' });
    mutate?.(record);
    this.seq += 1;
    const secs = Math.floor(atMs / 1000);
    const nanos = String((atMs % 1000) * 1e6).padStart(9, '0');
    this.entries.push({ sequenceNumber: this.seq, consensusTimestamp: `${secs}.${nanos}`, record });
  }
}

interface JobOpts {
  consumer?: string;
  provider: string;
  price?: number;
  start?: number;
  latencyMs?: number;
  stopAfter?: 'request' | 'offer' | 'accept' | 'pay';
  deadlineMs?: number;
}

function job(topic: Topic, o: JobOpts): string {
  const jobId = randomUUID();
  const price = o.price ?? 25;
  const start = o.start ?? T0;
  const latency = o.latencyMs ?? 4000;
  const consumer = o.consumer ?? C;
  const c2p = { jobId, fromAgent: consumer, toAgent: o.provider };
  const p2c = { jobId, fromAgent: o.provider, toAgent: consumer };
  const expiresAt = new Date(start + (o.deadlineMs ?? 600_000)).toISOString();

  topic.push(buildRequest(c2p, { capability: 'dataset', spec: {} }), start);
  if (o.stopAfter === 'request') return jobId;
  topic.push(buildOffer(p2c, { price, tokenId: '0.0.1', contractAddress: '0.0.9', expiresAt }), start + latency * 0.1);
  if (o.stopAfter === 'offer') return jobId;
  topic.push(buildAccept(c2p, { acceptedPrice: price }), start + latency * 0.2);
  if (o.stopAfter === 'accept') return jobId;
  topic.push(buildPay(c2p, { amount: price, txId: 'tx', contractJobRef: contractJobRef(jobId) }), start + latency * 0.3);
  if (o.stopAfter === 'pay') return jobId;
  topic.push(buildDeliver(p2c, { resultHash: 'f'.repeat(64), resultLocation: `mem://${jobId}` }), start + latency);
  return jobId;
}

/** Every record in the topic, as if its signature had been checked. */
const allSigned = (topic: Topic) => new Set(topic.entries.map((e) => e.sequenceNumber));

const event = (kind: EscrowEvent['kind'], jobId: string, at: number, over: Partial<EscrowEvent> = {}): EscrowEvent => ({
  kind,
  contractJobRef: contractJobRef(jobId),
  consumer: C,
  provider: P_FAST,
  amount: 25,
  consensusTimestamp: new Date(at).toISOString(),
  ...over,
});
const settled = (jobId: string, at = T0, over: Partial<EscrowEvent> = {}) =>
  (['JobFunded', 'JobDelivered', 'JobReleased'] as const).map((k, i) => event(k, jobId, at + i, over));

describe('computeReputation', () => {
  it('scores a completed job and measures consensus latency', () => {
    const topic = new Topic();
    job(topic, { provider: P_FAST, latencyMs: 4000 });
    const report = computeReputation({ entries: topic.entries });

    const p = report.providers[0]!;
    expect(p).toMatchObject({ accountId: P_FAST, completed: 1, volume: 25, medianLatencyMs: 4000, anomalies: 0 });
    expect(p.score).toBeGreaterThan(50);
    expect(report.jobs[0]!.outcome).toBe('completed');
    expect(report.consumers[0]).toMatchObject({ accountId: C, accepted: 1, paid: 1, paymentRate: 1 });
  });

  it('ranks a fast, reliable provider above a slow one that lets jobs expire', () => {
    const topic = new Topic();
    for (let i = 0; i < 5; i++) job(topic, { provider: P_FAST, latencyMs: 3000, start: T0 + i * 60_000 });
    for (let i = 0; i < 3; i++) job(topic, { provider: P_SLOW, latencyMs: 90_000, start: T0 + i * 60_000 });
    job(topic, { provider: P_SLOW, stopAfter: 'pay', deadlineMs: 60_000 });

    const report = computeReputation({ entries: topic.entries, now: T0 + 3_600_000 });
    const [first, second] = report.providers;
    expect(first!.accountId).toBe(P_FAST);
    expect(second).toMatchObject({ accountId: P_SLOW, completed: 3, expired: 1 });
    expect(first!.score).toBeGreaterThan(second!.score);
  });

  it('treats paid-but-undelivered as in progress until the deadline, then expired', () => {
    const topic = new Topic();
    job(topic, { provider: P_FAST, stopAfter: 'pay', deadlineMs: 60_000 });
    expect(computeReputation({ entries: topic.entries, now: T0 + 30_000 }).providers[0]!.inProgress).toBe(1);
    expect(computeReputation({ entries: topic.entries, now: T0 + 120_000 }).providers[0]!.expired).toBe(1);
  });

  it('does not penalise the provider when the consumer walks away before paying', () => {
    const topic = new Topic();
    job(topic, { provider: P_FAST, stopAfter: 'offer' });
    const p = computeReputation({ entries: topic.entries }).providers[0]!;
    expect(p).toMatchObject({ abandoned: 1, expired: 0, refunded: 0 });
    expect(p.reliability).toBe(0.5);
  });

  it('counts an escrow refund against the provider', () => {
    const topic = new Topic();
    const ok = job(topic, { provider: P_FAST });
    const bad = job(topic, { provider: P_FAST, stopAfter: 'pay' });
    const events = [...settled(ok), event('JobFunded', bad, T0), event('JobRefunded', bad, T0 + 900_000)];
    const report = computeReputation({ entries: topic.entries, escrowEvents: events, now: T0 });
    expect(report.providers[0]).toMatchObject({ completed: 1, refunded: 1 });
    expect(report.jobs.find((j) => j.jobId === ok)!.escrow).toBe('Released');
  });

  it('rejects a forged delivery sent by the consumer and blames the forger', () => {
    const topic = new Topic();
    const jobId = job(topic, { provider: P_FAST, stopAfter: 'pay' });
    topic.push(
      buildDeliver({ jobId, fromAgent: C, toAgent: P_FAST }, { resultHash: 'f'.repeat(64), resultLocation: 'x' }),
      T0 + 5000,
    );
    const report = computeReputation({ entries: topic.entries, verifiedSignatures: allSigned(topic), now: T0 + 10_000 });
    expect(report.jobs[0]!.outcome).toBe('in-progress');
    expect(report.anomalies).toEqual([expect.objectContaining({ agent: C, reason: expect.stringMatching(/deliver must go provider/) })]);
    expect(report.consumers[0]!.anomalies).toBe(1);
  });

  it('rejects a record whose content hash was tampered with', () => {
    const topic = new Topic();
    const jobId = randomUUID();
    topic.push(buildRequest({ jobId, fromAgent: C, toAgent: P_FAST }, { capability: 'dataset', spec: {} }), T0, (r) => {
      r.contentHash = '0'.repeat(64);
    });
    const report = computeReputation({ entries: topic.entries });
    expect(report.jobs).toHaveLength(0);
    expect(report.anomalies[0]!.reason).toMatch(/content hash/);
  });

  it('rejects an underpayment and a pay pointing at another escrow slot', () => {
    const topic = new Topic();
    const a = job(topic, { provider: P_FAST, stopAfter: 'accept' });
    topic.push(buildPay({ jobId: a, fromAgent: C, toAgent: P_FAST }, { amount: 1, txId: 't', contractJobRef: contractJobRef(a) }), T0 + 1);
    const b = job(topic, { provider: P_FAST, stopAfter: 'accept' });
    topic.push(buildPay({ jobId: b, fromAgent: C, toAgent: P_FAST }, { amount: 25, txId: 't', contractJobRef: contractJobRef(a) }), T0 + 2);

    const reasons = computeReputation({ entries: topic.entries }).anomalies.map((x) => x.reason);
    expect(reasons).toEqual([expect.stringMatching(/paid 1 < price 25/), expect.stringMatching(/different escrow slot/)]);
  });

  it('ignores log_decision records', () => {
    const topic = new Topic();
    const jobId = job(topic, { provider: P_FAST, stopAfter: 'pay' });
    topic.push(buildDeliver({ jobId, fromAgent: C, toAgent: C }, { resultHash: 'a', resultLocation: `decision:${jobId}` }), T0 + 10);
    const report = computeReputation({ entries: topic.entries, now: T0 + 20 });
    expect(report.jobs[0]!.outcome).toBe('in-progress');
    expect(report.anomalies).toHaveLength(0);
  });

  it('is deterministic and independent of delivery order of entries', () => {
    const topic = new Topic();
    for (let i = 0; i < 4; i++) job(topic, { provider: i % 2 ? P_FAST : P_SLOW, start: T0 + i * 1000, latencyMs: 2000 + i * 5000 });
    const a = computeReputation({ entries: topic.entries, now: T0 + 1e6 });
    const b = computeReputation({ entries: [...topic.entries].reverse(), now: T0 + 1e6 });
    expect(b.providers).toEqual(a.providers);
  });
});

describe('ReputationEngine', () => {
  it('replays the in-memory HCS log and flags bad signatures', async () => {
    const hedera = new InMemoryHederaClient();
    const { topicId } = await hedera.createTopic();
    const c = await hedera.createAccount('c');
    const p = await hedera.createAccount('p');
    const jobId = randomUUID();
    const c2p = { jobId, fromAgent: c.accountId, toAgent: p.accountId };
    const p2c = { jobId, fromAgent: p.accountId, toAgent: c.accountId };
    const expiresAt = new Date(Date.now() + 60_000).toISOString();

    await hedera.submitHcsMessage(topicId, buildRequest(c2p, { capability: 'dataset', spec: {} }));
    await hedera.submitHcsMessage(topicId, buildOffer(p2c, { price: 10, tokenId: '0.0.1', contractAddress: '0.0.9', expiresAt }));
    await hedera.submitHcsMessage(topicId, buildAccept(c2p, { acceptedPrice: 10 }));
    await hedera.submitHcsMessage(topicId, buildPay(c2p, { amount: 10, txId: 't', contractJobRef: contractJobRef(jobId) }));
    // A deliver with a forged signature (claims to be from the provider).
    await hedera.submitHcsMessage(topicId, {
      ...buildDeliver(p2c, { resultHash: 'f'.repeat(64), resultLocation: 'x' }),
      signature: 'forged',
    });

    const engine = new ReputationEngine({
      source: hcsLogSource(hedera.hcsLog, { topicId, verifySignature: (m) => hedera.verifyMessage(m) }),
    });
    const report = await engine.compute();
    expect(report.jobs[0]!.outcome).toBe('in-progress');
    expect(report.anomalies).toEqual([expect.objectContaining({ sequenceNumber: 5, reason: expect.stringMatching(/signature/) })]);
    // The provider did not send the forgery, so it is not blamed; with nothing settled it is unrated.
    expect(report.providers[0]).toMatchObject({ accountId: p.accountId, anomalies: 0, score: null });
    expect(report.signaturesVerified).toBe(true);
  });
});

describe('Mirror Node decoding', () => {
  it('uses real keccak256 (known ERC-20 Transfer topic)', () => {
    expect(bytesToHex(keccak_256(utf8ToBytes('Transfer(address,address,uint256)')))).toBe(
      'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    );
    // Topics seen in real logs of the v1 contract 0.0.11431806.
    expect(eventTopic('JobFunded(bytes32,address,address,uint256,uint64)')).toBe('0x8a5a73ed96020d59f150155db6982a21c22beed75d08ad7a1dd5eea313568604');
  });

  it('decodes an AgentEscrow log into an EscrowEvent', () => {
    const word = (n: number) => '0x' + n.toString(16).padStart(64, '0');
    const ref = contractJobRef(randomUUID());
    const ev = decodeEscrowLog({
      topics: [eventTopic('JobFunded(bytes32,address,address,uint256,uint64)'), ref, word(100), word(200)],
      data: '0x' + (25).toString(16).padStart(64, '0') + '0'.repeat(64),
      timestamp: '1794571200.000000001',
    });
    expect(ev).toEqual({ kind: 'JobFunded', contractJobRef: ref, consumer: C, provider: P_FAST, amount: 25, consensusTimestamp: '1794571200.000000001' });
    const v1 = decodeEscrowLog({ topics: [eventTopic('JobReleased(bytes32,address,uint256,bytes32)'), ref, word(200)], data: word(25), timestamp: '1.0' });
    expect(v1).toMatchObject({ kind: 'JobReleased', provider: P_FAST, amount: 25 });
    expect(v1).not.toHaveProperty('consumer');
    expect(decodeEscrowLog({ topics: ['0x' + '1'.repeat(64)], data: '0x', timestamp: '1' })).toBeNull();
  });

  it('pages through topic messages and decodes base64 records', async () => {
    const record = toHcsRecord(buildRequest({ jobId: randomUUID(), fromAgent: C, toAgent: P_FAST }, { capability: 'd', spec: {} }));
    const b64 = Buffer.from(JSON.stringify(record)).toString('base64');
    const pages: Record<string, unknown> = {
      '/api/v1/topics/0.0.5/messages?limit=100&order=asc': {
        messages: [{ sequence_number: 1, consensus_timestamp: '1.0', message: b64 }],
        links: { next: '/api/v1/topics/0.0.5/messages?page=2' },
      },
      '/api/v1/topics/0.0.5/messages?page=2': {
        messages: [{ sequence_number: 2, consensus_timestamp: '2.0', message: Buffer.from('not json').toString('base64') }],
        links: { next: null },
      },
    };
    const fakeFetch = (async (url: string) =>
      new Response(JSON.stringify(pages[url.replace('https://m', '')]), { status: 200 })) as unknown as typeof fetch;
    const entries = await new MirrorNodeClient('https://m', { fetchImpl: fakeFetch }).topicEntries('0.0.5');
    expect(entries.map((e) => e.sequenceNumber)).toEqual([1, 2]);
    expect(entries[0]!.record).toEqual(record);
    expect(entries[1]!.record).toBeNull();
  });

  it('joins chunked messages, even across polls', async () => {
    const record = toHcsRecord(buildRequest({ jobId: randomUUID(), fromAgent: C, toAgent: P_FAST }, { capability: 'é'.repeat(900), spec: {} }));
    const bytes = Buffer.from(JSON.stringify(record));
    const tx = { account_id: '0.0.1', transaction_valid_start: '5.0' };
    const chunk = (seq: number, number: number, part: Buffer) => ({
      sequence_number: seq,
      consensus_timestamp: `${seq}.0`,
      message: part.toString('base64'),
      chunk_info: { number, total: 2, initial_transaction_id: tx },
    });
    // 1023 splits a two-byte character, as real chunking may.
    const all = [chunk(1, 1, bytes.subarray(0, 1023)), chunk(2, 2, bytes.subarray(1023))];
    let visible = 1;
    const fakeFetch = (async (url: string) => {
      const after = Number(/gt:(\d+)/.exec(url)?.[1] ?? 0);
      return new Response(JSON.stringify({ messages: all.slice(0, visible).filter((m) => m.sequence_number > after) }));
    }) as unknown as typeof fetch;
    const reader = new TopicReader(new MirrorNodeClient('https://m', { fetchImpl: fakeFetch }), '0.0.5');
    expect(await reader.poll()).toEqual([]);
    visible = 2;
    expect(await reader.poll()).toEqual([{ sequenceNumber: 2, consensusTimestamp: '2.0', record }]);
    expect(await reader.poll()).toEqual([]);
  });

  it('retries server errors but not client errors', async () => {
    const statuses = [503, 200];
    let calls = 0;
    const flaky = (async () => new Response('{"messages":[]}', { status: statuses[calls++] })) as unknown as typeof fetch;
    await new MirrorNodeClient('https://m', { fetchImpl: flaky, retryDelayMs: 1 }).topicEntries('0.0.5');
    expect(calls).toBe(2);

    let bad = 0;
    const denied = (async () => (bad++, new Response('', { status: 400 }))) as unknown as typeof fetch;
    await expect(new MirrorNodeClient('https://m', { fetchImpl: denied, retryDelayMs: 1 }).topicEntries('0.0.5')).rejects.toThrow('400');
    expect(bad).toBe(1);
  });
});

describe('trust: history cannot be forged', () => {
  const now = T0 + 3_600_000;

  it('unsigned fake jobs earn nothing', () => {
    const topic = new Topic();
    for (let i = 0; i < 20; i++) job(topic, { provider: P_FAST });
    const report = computeReputation({ entries: topic.entries, escrowEvents: [], verifiedSignatures: new Set(), now });
    expect(report.providers).toEqual([]);
  });

  it('signed jobs that were never funded earn nothing', () => {
    const topic = new Topic();
    for (let i = 0; i < 20; i++) job(topic, { provider: P_FAST });
    const report = computeReputation({ entries: topic.entries, escrowEvents: [], verifiedSignatures: allSigned(topic), now });
    expect(report.providers[0]).toMatchObject({ score: null, completed: 0, volume: 0 });
    expect(report.jobs[0]!.outcome).toBe('unfunded');
  });

  it('messages forged in a provider\'s name do not hurt it', () => {
    const topic = new Topic();
    const jobId = job(topic, { provider: P_FAST });
    const signed = allSigned(topic);
    const opts = { escrowEvents: settled(jobId), verifiedSignatures: signed, now };
    const before = computeReputation({ entries: topic.entries, ...opts }).providers[0]!;
    for (let i = 0; i < 7; i++) {
      topic.push(buildDeliver({ jobId: randomUUID(), fromAgent: P_FAST, toAgent: C }, { resultHash: 'x', resultLocation: 'y' }), T0 + 9000 + i);
    }
    const after = computeReputation({ entries: topic.entries, ...opts });
    expect(after.providers[0]).toEqual(before);
    expect(after.anomalies).toHaveLength(7);
    expect(after.anomalies[0]).toMatchObject({ claimedAgent: P_FAST });
    expect(after.anomalies[0]).not.toHaveProperty('agent');
  });

  it('ignores escrow events of other parties and underfunded slots', () => {
    const topic = new Topic();
    const a = job(topic, { provider: P_FAST });
    const b = job(topic, { provider: P_FAST });
    const report = computeReputation({
      entries: topic.entries,
      escrowEvents: [...settled(a, T0, { consumer: '0.0.666' }), ...settled(b, T0, { amount: 1 })],
      verifiedSignatures: allSigned(topic),
      now,
    });
    expect(report.jobs.map((j) => j.outcome)).toEqual(['unfunded', 'unfunded']);
  });

  it('follows the escrow through review, dispute and resolution', () => {
    const topic = new Topic();
    const id = job(topic, { provider: P_FAST });
    topic.push(buildConfirm({ jobId: id, fromAgent: C, toAgent: P_FAST }, { resultHash: 'f'.repeat(64), verdict: 'disputed' }), T0 + 5000);
    const outcome = (...kinds: EscrowEvent['kind'][]) =>
      computeReputation({
        entries: topic.entries,
        escrowEvents: kinds.map((k, i) => event(k, id, T0 + i)),
        verifiedSignatures: allSigned(topic),
        now,
      }).jobs[0]!.outcome;
    expect(outcome('JobFunded', 'JobDelivered')).toBe('in-review');
    expect(outcome('JobFunded', 'JobDelivered', 'JobDisputed')).toBe('disputed');
    expect(outcome('JobFunded', 'JobDelivered', 'JobDisputed', 'JobReleased')).toBe('completed');
    expect(outcome('JobFunded', 'JobDelivered', 'JobDisputed', 'JobRefunded')).toBe('refunded');
  });

  it('does not blame a provider for a job funded after the offer expired', () => {
    const topic = new Topic();
    const id = job(topic, { provider: P_FAST, stopAfter: 'pay', deadlineMs: 60_000 });
    const report = computeReputation({
      entries: topic.entries,
      escrowEvents: [event('JobFunded', id, T0 + 600_000), event('JobRefunded', id, T0 + 700_000)],
      verifiedSignatures: allSigned(topic),
      now,
    });
    expect(report.providers[0]).toMatchObject({ refunded: 0, score: null });
  });

  it('values ten different consumers above ten jobs with the same one', () => {
    const run = (consumer: (i: number) => string) => {
      const topic = new Topic();
      const events: EscrowEvent[] = [];
      for (let i = 0; i < 10; i++) {
        const c = consumer(i);
        events.push(...settled(job(topic, { provider: P_FAST, consumer: c, start: T0 + i * 10_000 }), T0 + i * 10_000, { consumer: c }));
      }
      return computeReputation({ entries: topic.entries, escrowEvents: events, verifiedSignatures: allSigned(topic), now }).providers[0]!;
    };
    const diverse = run((i) => `0.0.${1000 + i}`);
    const repeat = run(() => C);
    expect(diverse.distinctConsumers).toBe(10);
    expect(diverse.score!).toBeGreaterThan(repeat.score!);
  });
});

describe('signature verification without the SDK', () => {
  // Record #1 of testnet topic 0.0.11431745 and the public key of its sender.
  const key: AccountKey = { type: 'ECDSA_SECP256K1', key: '02b7c326ad50b25b03ecb3e663fe50b58035a0a06576bd1972aefd3dd45257b514' };
  const message = {
    "type": "request",
    "jobId": "00000000-0000-4000-8000-000000000001",
    "fromAgent": "0.0.11431747",
    "toAgent": "0.0.11431749",
    "timestamp": "2026-11-12T22:22:44.187Z",
    "payload": {
      "capability": "dataset",
      "spec": {}
    },
    "signature": "2acb1ed4ca8181c32930d68c38ae65f26e747ec3a10ec8a910c86f2a261b55a3574ef2478a6d4b6733f2e44c57f07116bac22227b6c42f3b4da63446206a17da"
  } as unknown as AgentMessage;

  it('accepts a real Hedera signature and rejects any change', () => {
    expect(verifyWithKey(message, key)).toBe(true);
    expect(verifyWithKey({ ...message, toAgent: '0.0.1' }, key)).toBe(false);
    expect(verifyWithKey({ ...message, signature: 'junk' }, key)).toBe(false);
  });
});
