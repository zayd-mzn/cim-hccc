/**
 * Who really sent a message, according to the public keys on the ledger.
 */
import { verifyWithKey, type AccountKey, type AgentMessage } from '@agent-market/protocol';
import type { MirrorNodeClient } from './mirror.js';

export { verifyWithKey, type AccountKey };

/**
 * A verifier backed by the Mirror Node. Keys are cached. An account that does not exist
 * fails verification; an unreachable Mirror Node throws, so an outage is never mistaken
 * for a forgery.
 */
export function mirrorSignatureVerifier(mirror: MirrorNodeClient): (message: AgentMessage) => Promise<boolean> {
  const keys = new Map<string, Promise<AccountKey | null>>();
  return async (message) => {
    let key = keys.get(message.fromAgent);
    if (!key) {
      key = mirror.accountKey(message.fromAgent);
      keys.set(message.fromAgent, key);
      key.catch(() => keys.delete(message.fromAgent));
    }
    const resolved = await key;
    return resolved !== null && verifyWithKey(message, resolved);
  };
}
