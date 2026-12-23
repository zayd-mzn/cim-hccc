/**
 * Cross-component references and record classification.
 *
 * These live in the protocol package (not in hedera-core or the MCP server) so
 * every reader of the audit log — agents, x402 verifier, reputation engine,
 * dashboard — derives them the SAME way.
 */
import { sha256Hex } from './canonical.js';
import type { AgentMessage } from './messages.js';

/**
 * The on-chain key of a job in the AgentEscrow contract, as 0x-hex bytes32.
 *
 *   contractJobRef(jobId) = "0x" + sha256(jobId)
 *
 * AgentEscrow stores a job under (consumer, contractJobRef) and every escrow
 * event carries both. It is the value of `PayPayload.contractJobRef`.
 */
export function contractJobRef(jobId: string): string {
  return `0x${sha256Hex(jobId)}`;
}

/** v1 only: prefix `log_decision` used in `deliver.resultLocation`. */
export const DECISION_LOCATION_PREFIX = 'decision:';

/**
 * Whether a message is an agent decision note rather than a handshake step.
 * v2 has a dedicated `decision` type. v1 disguised decisions as a self-addressed
 * `deliver` with `resultLocation = "decision:<jobId>"`; still recognised so old
 * records are not mistaken for deliveries.
 */
export function isDecisionRecord(message: AgentMessage): boolean {
  if (message.type === 'decision') return true;
  if (message.type !== 'deliver') return false;
  const location = (message.payload as { resultLocation?: unknown }).resultLocation;
  return (
    message.fromAgent === message.toAgent &&
    typeof location === 'string' &&
    location.startsWith(DECISION_LOCATION_PREFIX)
  );
}

/**
 * Who sends each handshake step: 'consumer' or 'provider'. `pay` is sent by
 * the consumer (addressed to the provider; the funds go to the escrow).
 */
export const SENDER_ROLE = {
  request: 'consumer',
  offer: 'provider',
  accept: 'consumer',
  pay: 'consumer',
  deliver: 'provider',
  confirm: 'consumer',
} as const satisfies Record<Exclude<AgentMessage['type'], 'decision'>, 'consumer' | 'provider'>;
