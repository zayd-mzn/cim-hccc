/**
 * Consumer-side payment: fund the escrow, then produce the signed `pay` message
 * that serves as the x402 proof (and later as the HCS audit record).
 */
import { buildPay, contractJobRef, type AgentMessage } from '@agent-market/protocol';
import type { EscrowClient, EscrowTxResult, FundInput } from '@agent-market/hedera-core';
import { offerFromRequirements } from './requirements.js';
import type { PaymentRequirements } from './wire.js';

/** Given a 402 challenge, pay it and return the signed `pay` message. */
export type X402PayFn = (req: PaymentRequirements) => Promise<AgentMessage<'pay'>>;

/** Build + sign a `pay` message for an already-funded escrow. */
export async function buildSignedPayMessage(input: {
  jobId: string;
  payer: string;
  provider: string;
  amount: number;
  txId: string;
  contractJobRef: string;
  sign: (accountId: string, message: AgentMessage) => Promise<string>;
}): Promise<AgentMessage<'pay'>> {
  const unsigned = buildPay(
    { jobId: input.jobId, fromAgent: input.payer, toAgent: input.provider },
    { amount: input.amount, txId: input.txId, contractJobRef: input.contractJobRef },
  );
  const signature = await input.sign(input.payer, unsigned);
  return { ...unsigned, signature };
}

export interface EscrowPayerOptions {
  /** Consumer Hedera account id paying for jobs. */
  payer: string;
  escrow: Pick<EscrowClient, 'fundJob' | 'getJob' | 'escrowAddress'>;
  /** Signs with the payer's key (HederaClient.signMessage — server-custodial in the PoC). */
  sign: (accountId: string, message: AgentMessage) => Promise<string>;
  /** Refuse any single payment above this (agent spend guard). */
  maxAmount?: number;
  /** The only token this payer pays with. The escrow holds exactly one token. */
  tokenId?: string;
}

/** An X402PayFn that funds AgentEscrow via an EscrowClient. */
export function createEscrowPayer(opts: EscrowPayerOptions): X402PayFn {
  return async (req) => {
    const offer = offerFromRequirements(req);
    if (opts.maxAmount !== undefined && offer.amount > opts.maxAmount) {
      throw new Error(`x402: payment of ${offer.amount} exceeds max ${opts.maxAmount}`);
    }
    // Funds go to OUR escrow. If the seller expects another contract or token, paying
    // would lock money the seller will never recognise.
    if (offer.contractAddress !== opts.escrow.escrowAddress) {
      throw new Error(`x402: seller wants escrow ${offer.contractAddress}, this payer uses ${opts.escrow.escrowAddress}`);
    }
    if (opts.tokenId !== undefined && offer.tokenId !== opts.tokenId) {
      throw new Error(`x402: seller wants token ${offer.tokenId}, this payer uses ${opts.tokenId}`);
    }

    const ref = { jobId: offer.jobId, consumerId: opts.payer, providerId: offer.providerAccountId };
    const funded = await fundOnce(opts.escrow, { ...ref, amount: offer.amount, deadline: offer.deadline, reviewWindow: offer.reviewWindow });
    return buildSignedPayMessage({
      jobId: offer.jobId,
      payer: opts.payer,
      provider: offer.providerAccountId,
      amount: offer.amount,
      txId: funded.txId,
      contractJobRef: funded.contractJobRef,
      sign: opts.sign,
    });
  };
}

/** Fund the job, or pick up a payment that already landed (e.g. the process died right after it). */
async function fundOnce(escrow: EscrowPayerOptions['escrow'], input: FundInput): Promise<EscrowTxResult> {
  const existing = await escrow.getJob(input);
  if (existing.status === 'None') return escrow.fundJob(input);
  if (existing.status !== 'Held' || existing.provider !== input.providerId || existing.amount !== input.amount) {
    throw new Error(`x402: job ${input.jobId} is already in escrow on different terms (${existing.status})`);
  }
  const contractRef = contractJobRef(input.jobId);
  return { txId: `recovered:${contractRef}`, contractJobRef: contractRef };
}
