/**
 * Canonicalization + hashing. Isomorphic: the same code runs in Node services
 * and in the browser dashboard (SHA-256 from @noble/hashes, no node:crypto).
 *
 * contentHash = sha256 of canonical(message minus signature). The sender signs
 * the 32 raw bytes of that hash with its Hedera key.
 */
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { AgentMessage } from './messages.js';

/**
 * Produce a deterministic JSON string with recursively sorted object keys.
 * Arrays keep their order; objects are key-sorted; primitives are stringified
 * by JSON.stringify. This is the canonical form that gets hashed and signed.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // Null prototype: a "__proto__" key must be hashed like any other, not swallowed.
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = sortKeys(obj[key]);
    }
    return sorted;
  }
  return value;
}

/** The message stripped of its signature — the thing that is hashed + signed. */
export function unsignedMessage(message: AgentMessage): Omit<AgentMessage, 'signature'> {
  const { signature: _signature, ...rest } = message;
  return rest;
}

/** sha256 (hex) of the canonical form of the unsigned message. */
export function contentHash(message: AgentMessage): string {
  return sha256Hex(canonicalize(unsignedMessage(message)));
}

/** sha256 (hex) of an arbitrary string — used for result-hash of delivered data. */
export function sha256Hex(data: string): string {
  return bytesToHex(sha256(utf8ToBytes(data)));
}

/** sha256 (hex) of raw bytes — used for hashing delivered dataset buffers. */
export function sha256HexBytes(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}
