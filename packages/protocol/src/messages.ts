/**
 * Message envelope + per-type payloads (protocol v2; see docs/PROTOCOL.md).
 *
 * A job is a 5-message handshake, optionally closed by the consumer's verdict:
 *   Consumer ── request ──▶ Provider
 *   Consumer ◀── offer  ──  Provider
 *   Consumer ── accept  ──▶ Provider
 *   Consumer ── pay     ──▶ Provider   (funds go to AgentEscrow)
 *   Consumer ◀── deliver ── Provider
 *   Consumer ── confirm ──▶ Provider   (accepted → escrow released | disputed)
 *
 * `decision` is not a handshake step: it records an agent's own reasoning.
 *
 * v2 is additive over v1 (new types, new optional fields), except that prices
 * and amounts must now be whole credits: the token has 0 decimals.
 */
import { z } from 'zod';

export const PROTOCOL_VERSION = 2;

export const MESSAGE_TYPES = ['request', 'offer', 'accept', 'pay', 'deliver', 'confirm', 'decision'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

// ---------------------------------------------------------------------------
// Per-type payloads
// ---------------------------------------------------------------------------

/** A whole number of credits (the HTS token has 0 decimals). */
export const CreditsSchema = z.number().int().positive();

/** request — Consumer asks for a service. */
export const RequestPayloadSchema = z.object({
  capability: z.string().min(1),
  spec: z.record(z.string(), z.unknown()),
});
export type RequestPayload = z.infer<typeof RequestPayloadSchema>;

/** offer — Provider quotes a price. */
export const OfferPayloadSchema = z.object({
  price: CreditsSchema,
  tokenId: z.string().min(1),
  contractAddress: z.string().min(1),
  /** The offer must be paid before this. */
  expiresAt: z.iso.datetime(),
  /** Delivery deadline = the escrow refund deadline. Absent in v1 (= expiresAt). */
  deliverBy: z.iso.datetime().optional(),
  /** Seconds the consumer has to accept or dispute after delivery. */
  reviewWindow: z.number().int().positive().optional(),
});
export type OfferPayload = z.infer<typeof OfferPayloadSchema>;

/** accept — Consumer agrees to the offer. */
export const AcceptPayloadSchema = z.object({
  acceptedPrice: CreditsSchema,
});
export type AcceptPayload = z.infer<typeof AcceptPayloadSchema>;

/** pay — Consumer records payment into the settlement contract. */
export const PayPayloadSchema = z.object({
  amount: CreditsSchema,
  txId: z.string().min(1),
  contractJobRef: z.string().min(1),
});
export type PayPayload = z.infer<typeof PayPayloadSchema>;

/** deliver — Provider delivers the result (only the hash is authoritative). */
export const DeliverPayloadSchema = z.object({
  resultHash: z.string().min(1),
  resultLocation: z.string().min(1),
});
export type DeliverPayload = z.infer<typeof DeliverPayloadSchema>;

/** confirm — Consumer's verdict on the delivery, after checking it against resultHash. */
export const ConfirmPayloadSchema = z.object({
  resultHash: z.string().min(1),
  verdict: z.enum(['accepted', 'disputed']),
  reason: z.string().max(500).optional(),
});
export type ConfirmPayload = z.infer<typeof ConfirmPayloadSchema>;

/** decision — an agent's own rationale, addressed to itself. */
export const DecisionPayloadSchema = z.object({
  rationale: z.string().min(1).max(2000),
});
export type DecisionPayload = z.infer<typeof DecisionPayloadSchema>;

/** Maps a message type to its payload type. */
export interface PayloadByType {
  request: RequestPayload;
  offer: OfferPayload;
  accept: AcceptPayload;
  pay: PayPayload;
  deliver: DeliverPayload;
  confirm: ConfirmPayload;
  decision: DecisionPayload;
}

const payloadSchemaByType = {
  request: RequestPayloadSchema,
  offer: OfferPayloadSchema,
  accept: AcceptPayloadSchema,
  pay: PayPayloadSchema,
  deliver: DeliverPayloadSchema,
  confirm: ConfirmPayloadSchema,
  decision: DecisionPayloadSchema,
} as const satisfies Record<MessageType, z.ZodType>;

// ---------------------------------------------------------------------------
// Message envelope
// ---------------------------------------------------------------------------

export const AgentMessageSchema = z.object({
  type: z.enum(MESSAGE_TYPES),
  jobId: z.guid(),
  fromAgent: z.string().min(1), // Hedera account id of sender
  toAgent: z.string().min(1), // Hedera account id of recipient
  timestamp: z.iso.datetime(), // ISO 8601, sender-claimed (HCS gives authoritative order)
  payload: z.record(z.string(), z.unknown()),
  signature: z.string(), // sender signs canonical(message minus signature) with its Hedera key
});

/** The envelope every protocol message shares. */
export interface AgentMessage<T extends MessageType = MessageType> {
  type: T;
  jobId: string;
  fromAgent: string;
  toAgent: string;
  timestamp: string;
  payload: PayloadByType[T];
  signature: string;
}

/**
 * Validate an unknown value as an AgentMessage, including the type-specific
 * payload. Throws a ZodError on failure.
 */
export function parseAgentMessage(input: unknown): AgentMessage {
  const base = AgentMessageSchema.parse(input);
  const payloadSchema = payloadSchemaByType[base.type];
  const payload = payloadSchema.parse(base.payload);
  return { ...base, payload } as AgentMessage;
}

/** Non-throwing variant. */
export function safeParseAgentMessage(
  input: unknown,
): { success: true; message: AgentMessage } | { success: false; error: z.ZodError } {
  const base = AgentMessageSchema.safeParse(input);
  if (!base.success) return { success: false, error: base.error };
  const payloadResult = payloadSchemaByType[base.data.type].safeParse(base.data.payload);
  if (!payloadResult.success) return { success: false, error: payloadResult.error };
  return {
    success: true,
    message: { ...base.data, payload: payloadResult.data } as AgentMessage,
  };
}
