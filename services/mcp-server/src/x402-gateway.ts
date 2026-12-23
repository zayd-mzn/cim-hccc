/**
 * X402PaymentGateway — PaymentGateway with x402 semantics over AgentEscrow.
 *
 *   pay     → fund the escrow and sign the protocol `pay` message (the X-PAYMENT proof)
 *   verify  → the full x402 verifier: signature, job/provider/slot binding, amount, and
 *             the escrow actually holding the funds on the offered terms
 *
 * Works with InMemoryEscrowClient locally and SdkHederaClient on testnet.
 */
import type { EscrowClient, EscrowJob, EscrowRef, HederaClient } from '@agent-market/hedera-core';
import {
  DEFAULT_NETWORK,
  PaymentPayloadSchema,
  buildPaymentRequirements,
  createEscrowPayer,
  decodeHeader,
  encodeHeader,
  toPaymentPayload,
  verifyPayment,
  type PaymentPayload,
  type PaymentRequirements,
} from '@agent-market/x402';
import type { PaymentGateway, PaymentProof, PaymentRequired } from './payment.js';

export class X402PaymentGateway implements PaymentGateway {
  constructor(
    private readonly escrow: EscrowClient,
    private readonly hedera: Pick<HederaClient, 'signMessage' | 'verifyMessage'>,
    private readonly network: string = DEFAULT_NETWORK,
  ) {}

  get contractAddress(): string {
    return this.escrow.escrowAddress;
  }

  /** What an HTTP 402 body would carry for these terms. */
  requirementsFor(terms: PaymentRequired): PaymentRequirements {
    return buildPaymentRequirements(terms, { resource: `agent-market://jobs/${terms.jobId}`, network: this.network });
  }

  async pay(terms: PaymentRequired, consumerId: string): Promise<PaymentProof> {
    const payer = createEscrowPayer({
      payer: consumerId,
      escrow: this.escrow,
      tokenId: terms.tokenId,
      sign: (accountId, message) => this.hedera.signMessage(accountId, message),
    });
    const payMessage = await payer(this.requirementsFor(terms));
    return { payMessage, x402: encodeHeader(toPaymentPayload(payMessage, this.network)) };
  }

  async verify(terms: PaymentRequired, proof: PaymentProof): Promise<string | null> {
    let payment: PaymentPayload;
    try {
      payment = decodeHeader(proof.x402, PaymentPayloadSchema) as PaymentPayload;
    } catch {
      return 'malformed X-PAYMENT payload';
    }
    const result = await verifyPayment(payment, this.requirementsFor(terms), {
      escrow: this.escrow,
      verifySignature: (m) => this.hedera.verifyMessage(m),
    });
    return result.valid ? null : result.reason;
  }

  status(ref: EscrowRef): Promise<EscrowJob> {
    return this.escrow.getJob(ref);
  }
  async submitDelivery(ref: EscrowRef, resultHash: string): Promise<string> {
    return (await this.escrow.deliverJob(ref, resultHash)).txId;
  }
  async accept(ref: EscrowRef): Promise<string> {
    return (await this.escrow.acceptJob(ref)).txId;
  }
  async dispute(ref: EscrowRef, reasonHash: string): Promise<string> {
    return (await this.escrow.disputeJob(ref, reasonHash)).txId;
  }
  async claim(ref: EscrowRef): Promise<string> {
    return (await this.escrow.claimJob(ref)).txId;
  }
  async refund(ref: EscrowRef): Promise<string> {
    return (await this.escrow.refundJob(ref)).txId;
  }
}
