/**
 * Hedera signature verification without the Hedera SDK, so services, agents and the browser
 * dashboard all use the same check. ED25519 signs the bytes directly, ECDSA(secp256k1)
 * signs their keccak256.
 */
import { ed25519 } from '@noble/curves/ed25519';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { hexToBytes } from '@noble/hashes/utils';
import { contentHash } from './canonical.js';
import type { AgentMessage } from './messages.js';

export interface AccountKey {
  type: 'ED25519' | 'ECDSA_SECP256K1';
  /** Raw public key, hex. */
  key: string;
}

/** Recognise a raw public key by its length: 32 bytes ED25519, 33 bytes compressed ECDSA. */
export function parsePublicKey(hex: string): AccountKey {
  const key = hex.replace(/^0x/, '').toLowerCase();
  if (/^[0-9a-f]{64}$/.test(key)) return { type: 'ED25519', key };
  if (/^0[23][0-9a-f]{64}$/.test(key)) return { type: 'ECDSA_SECP256K1', key };
  throw new Error('expected a raw public key in hex: 32 bytes (ED25519) or 33 bytes (compressed ECDSA)');
}

/** Does `signature` (hex) cover `bytes`? False for malformed input. */
export function verifyBytes(bytes: Uint8Array, signature: string, key: AccountKey): boolean {
  try {
    const sig = hexToBytes(signature);
    const publicKey = hexToBytes(key.key);
    return key.type === 'ED25519'
      ? ed25519.verify(sig, bytes, publicKey)
      : secp256k1.verify(sig, keccak_256(bytes), publicKey, { lowS: false });
  } catch {
    return false; // malformed hex, wrong length, point not on curve
  }
}

/** Did the holder of `key` sign this message? */
export function verifyWithKey(message: AgentMessage, key: AccountKey): boolean {
  return verifyBytes(hexToBytes(contentHash(message)), message.signature, key);
}
