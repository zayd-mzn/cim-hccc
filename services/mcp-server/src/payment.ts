/**
 * PaymentGateway — the seam between the marketplace engine and x402 + AgentEscrow.
 *
 * Stateless: every method receives what it needs, so a restarted server can continue any
 * job. X402PaymentGateway is the implementation; which EscrowClient it is given decides
 * whether settlement happens in memory or on Hedera.
 */
import type { AgentMessage } from '@agent-market/protocol';
import type { EscrowJob, EscrowRef } from '@agent-market/hedera-core';
import type { EscrowOffer } from '@agent-market/x402';

/** The x402 "402 Payment Required" terms a consumer must satisfy. */
export type PaymentRequired = EscrowOffer;

export interface PaymentProof {
  /** The signed protocol `pay` message: the x402 proof AND the HCS audit record. */
  payMessage: AgentMessage<'pay'>;
  /** The same message as an `X-PAYMENT` header value. */
  x402: string;
}

export interface PaymentGateway {
  /** Escrow contract that offers must name. */
  readonly contractAddress: string;
  /** Consumer funds the escrow. Safe to repeat: an existing payment is picked up, not doubled. */
  pay(terms: PaymentRequired, consumerId: string): Promise<PaymentProof>;
  /** Check a proof against the terms and the escrow. Returns why it fails, or null if valid. */
  verify(terms: PaymentRequired, proof: PaymentProof): Promise<string | null>;
  status(ref: EscrowRef): Promise<EscrowJob>;
  /** Provider commits to the result hash; opens the review window. */
  submitDelivery(ref: EscrowRef, resultHash: string): Promise<string>;
  accept(ref: EscrowRef): Promise<string>;
  dispute(ref: EscrowRef, reasonHash: string): Promise<string>;
  claim(ref: EscrowRef): Promise<string>;
  refund(ref: EscrowRef): Promise<string>;
}
