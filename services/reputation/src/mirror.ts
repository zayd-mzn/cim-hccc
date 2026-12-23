/**
 * Mirror Node reader: the HCS audit topic, AgentEscrow event logs and account keys.
 *
 * Read-only public REST (no keys, no gRPC). Runs in Node and in the browser.
 */
import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { AccountKey } from './signature.js';
import type { EscrowEvent, EscrowEventKind, TopicEntry } from './types.js';

export const TESTNET_MIRROR = 'https://testnet.mirrornode.hedera.com';

type Party = 'consumer' | 'provider';

/**
 * Every AgentEscrow event, v1 and v2 (v1 contracts still hold history). All index `jobId`
 * as topic[1] and the listed parties after it; `amount` is the first word of `data`.
 */
const EVENTS: Array<{ signature: string; kind: EscrowEventKind; parties: Party[] }> = [
  { signature: 'JobFunded(bytes32,address,address,uint256,uint64)', kind: 'JobFunded', parties: ['consumer', 'provider'] },
  { signature: 'JobDelivered(bytes32,address,address,uint256,bytes32,uint64)', kind: 'JobDelivered', parties: ['consumer', 'provider'] },
  { signature: 'JobReleased(bytes32,address,address,uint256)', kind: 'JobReleased', parties: ['consumer', 'provider'] },
  { signature: 'JobRefunded(bytes32,address,address,uint256)', kind: 'JobRefunded', parties: ['consumer', 'provider'] },
  { signature: 'JobDisputed(bytes32,address,address,uint256,bytes32)', kind: 'JobDisputed', parties: ['consumer', 'provider'] },
  { signature: 'JobReleased(bytes32,address,uint256,bytes32)', kind: 'JobReleased', parties: ['provider'] }, // v1
  { signature: 'JobRefunded(bytes32,address,uint256)', kind: 'JobRefunded', parties: ['consumer'] }, // v1
];

/** keccak256 of an event signature = log topic[0]. */
export function eventTopic(signature: string): string {
  return `0x${bytesToHex(keccak_256(utf8ToBytes(signature)))}`;
}

const EVENT_BY_TOPIC = new Map(EVENTS.map((e) => [eventTopic(e.signature), e]));

export interface MirrorLog {
  topics: string[];
  data: string;
  timestamp: string;
}

/** Decode one AgentEscrow log. Returns null for logs of other events. */
export function decodeEscrowLog(log: MirrorLog): EscrowEvent | null {
  const event = EVENT_BY_TOPIC.get((log.topics[0] ?? '').toLowerCase());
  const jobRef = log.topics[1];
  if (!event || !jobRef) return null;
  const data = log.data.replace(/^0x/, '');
  const decoded: EscrowEvent = {
    kind: event.kind,
    contractJobRef: `0x${jobRef.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`,
    amount: data.length >= 64 ? Number(BigInt(`0x${data.slice(0, 64)}`)) : 0,
    consensusTimestamp: log.timestamp,
  };
  event.parties.forEach((party, i) => {
    const topic = log.topics[2 + i];
    if (topic) decoded[party] = accountFromTopic(topic);
  });
  return decoded;
}

/** Long-zero address → "0.0.N"; an alias address stays 0x-hex. */
function accountFromTopic(topic: string): string {
  const value = BigInt(topic);
  return value < 1n << 64n ? `0.0.${value}` : `0x${value.toString(16).padStart(40, '0')}`;
}

export interface RawTopicMessage {
  sequence_number: number;
  consensus_timestamp: string;
  message: string;
  payer_account_id?: string;
  chunk_info?: {
    number: number;
    total: number;
    initial_transaction_id: { account_id: string; transaction_valid_start: string };
  } | null;
}

export interface MirrorOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Extra attempts on network errors, 429 and 5xx. */
  retries?: number;
  retryDelayMs?: number;
}

export class MirrorNodeClient {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly baseUrl: string = TESTNET_MIRROR,
    private readonly opts: MirrorOptions = {},
  ) {
    // Wrapped: browsers throw "Illegal invocation" if fetch is called as a method.
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** Every complete message on a topic. To follow a topic, keep a TopicReader instead. */
  topicEntries(topicId: string): Promise<TopicEntry[]> {
    return new TopicReader(this, topicId).poll();
  }

  rawTopicMessages(topicId: string, afterSequence = 0): Promise<RawTopicMessage[]> {
    const q = afterSequence > 0 ? `&sequencenumber=gt:${afterSequence}` : '';
    return this.paged<RawTopicMessage>(`/api/v1/topics/${topicId}/messages?limit=100&order=asc${q}`, 'messages');
  }

  /** All AgentEscrow events emitted by a contract. */
  async escrowEvents(contractId: string): Promise<EscrowEvent[]> {
    const logs = await this.paged<MirrorLog>(`/api/v1/contracts/${contractId}/results/logs?limit=100&order=asc`, 'logs');
    return logs.map(decodeEscrowLog).filter((e): e is EscrowEvent => e !== null);
  }

  /** The account's public key, or null if it does not exist or has no simple key. */
  async accountKey(accountId: string): Promise<AccountKey | null> {
    if (!/^\d+\.\d+\.\d+$/.test(accountId)) return null;
    const body = (await this.get(`/api/v1/accounts/${accountId}?limit=1&transactions=false`)) as {
      key?: { _type: string; key: string } | null;
    } | null;
    const key = body?.key;
    if (key?._type !== 'ED25519' && key?._type !== 'ECDSA_SECP256K1') return null;
    return { type: key._type, key: key.key };
  }

  private async paged<T>(path: string, key: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path;
    while (next) {
      const body = (await this.get(next)) as (Record<string, unknown> & { links?: { next?: string | null } }) | null;
      if (!body) throw new Error(`mirror node: ${next} not found`);
      out.push(...((body[key] as T[] | undefined) ?? []));
      next = body.links?.next ?? null;
    }
    return out;
  }

  /** GET with timeout and retries. Returns null on 404. */
  private async get(path: string): Promise<unknown> {
    const retries = this.opts.retries ?? 2;
    let last = new Error('mirror node unreachable');
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, (this.opts.retryDelayMs ?? 500) * 2 ** (attempt - 1)));
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, { signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000) });
        if (res.ok) return await res.json();
        if (res.status === 404) return null;
        last = new Error(`mirror node ${res.status} for ${path}`);
        if (res.status !== 429 && res.status < 500) break;
      } catch (err) {
        last = new Error(`mirror node unreachable: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw last;
  }
}

/**
 * Follows a topic. HCS splits messages over 1 KB into chunks that the Mirror Node returns
 * separately; the reader joins them, across polls if needed. A joined message takes the
 * sequence number and time of its last chunk: the moment it became complete.
 */
export class TopicReader {
  private cursor = 0;
  private readonly partial = new Map<string, Map<number, Uint8Array>>();

  constructor(
    private readonly mirror: MirrorNodeClient,
    private readonly topicId: string,
  ) {}

  /** Messages completed since the previous poll. */
  async poll(): Promise<TopicEntry[]> {
    const raw = await this.mirror.rawTopicMessages(this.topicId, this.cursor);
    const out: TopicEntry[] = [];
    for (const m of raw) {
      if (m.sequence_number <= this.cursor) continue; // overlapping poll
      this.cursor = m.sequence_number;
      const bytes = this.join(m);
      if (!bytes) continue;
      out.push({
        sequenceNumber: m.sequence_number,
        consensusTimestamp: m.consensus_timestamp,
        record: safeJson(new TextDecoder().decode(bytes)),
      });
    }
    return out;
  }

  private join(m: RawTopicMessage): Uint8Array | null {
    const bytes = Uint8Array.from(atob(m.message), (c) => c.charCodeAt(0));
    const chunk = m.chunk_info;
    if (!chunk || chunk.total <= 1) return bytes;

    const tx = chunk.initial_transaction_id;
    const key = `${m.payer_account_id ?? ''}/${tx.account_id}@${tx.transaction_valid_start}`;
    const parts = this.partial.get(key) ?? new Map<number, Uint8Array>();
    parts.set(chunk.number, bytes);
    this.partial.set(key, parts);
    if (parts.size < chunk.total) return null;

    this.partial.delete(key);
    const ordered = [...parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part);
    const joined = new Uint8Array(ordered.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of ordered) {
      joined.set(part, offset);
      offset += part.length;
    }
    return joined;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
