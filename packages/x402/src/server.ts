/**
 * Provider-side HTTP guard: wrap a node:http handler so it answers
 * `402 Payment Required` until a valid X-PAYMENT proof is presented.
 *
 * Framework-free (plain IncomingMessage/ServerResponse) so it works under
 * node:http, Express or Fastify's raw handlers alike.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { verifyPayment, type X402VerifierDeps } from './verifier.js';
import {
  PAYMENT_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PaymentPayloadSchema,
  X402_VERSION,
  decodeHeader,
  encodeHeader,
  type PaymentPayload,
  type PaymentRequiredResponse,
  type PaymentRequirements,
  type SettlementResponse,
} from './wire.js';
import { sha256Hex, type AgentMessage } from '@agent-market/protocol';
import type { EscrowClient } from '@agent-market/hedera-core';

export interface PaidContext {
  requirements: PaymentRequirements;
  payer: string;
  payMessage: AgentMessage<'pay'>;
}

export interface X402GuardOptions extends X402VerifierDeps {
  /**
   * Requirements for this request, or null if the resource is unknown (→ 404).
   * Typically looks up the job's offer by the jobId in the URL.
   */
  requirements: (req: IncomingMessage) => Promise<PaymentRequirements | null> | PaymentRequirements | null;
  /** Called exactly once per payment, before the first response (e.g. to log `pay` to HCS). */
  onPaid?: (ctx: PaidContext) => Promise<void> | void;
  /**
   * How many times one payment is served while its escrow is still Held. More than one
   * so a client that lost the response can retry; bounded so a proof is not a free pass.
   */
  maxServes?: number;
}

interface PaymentUse {
  serves: number;
  /** Settles when onPaid has run; shared by concurrent requests with the same proof. */
  accepted: Promise<void>;
}

export type PaidHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: PaidContext,
) => Promise<void> | void;

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function send402(res: ServerResponse, requirements: PaymentRequirements, error: string): void {
  const body: PaymentRequiredResponse = { x402Version: X402_VERSION, error, accepts: [requirements] };
  sendJson(res, 402, body);
}

export function withX402(opts: X402GuardOptions, handler: PaidHandler) {
  const maxServes = opts.maxServes ?? 3;
  /** Keyed by payer + job: the escrow accepts one payment per pair. */
  const used = new Map<string, PaymentUse>();

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const requirements = await opts.requirements(req);
      if (!requirements) {
        sendJson(res, 404, { error: 'unknown resource' });
        return;
      }

      const header = req.headers[PAYMENT_HEADER.toLowerCase()];
      if (typeof header !== 'string' || header.length === 0) {
        send402(res, requirements, `${PAYMENT_HEADER} header is required`);
        return;
      }

      let payment: PaymentPayload;
      try {
        payment = decodeHeader(header, PaymentPayloadSchema) as PaymentPayload;
      } catch {
        send402(res, requirements, `malformed ${PAYMENT_HEADER} header`);
        return;
      }

      const result = await verifyPayment(payment, requirements, opts);
      if (!result.valid) {
        send402(res, requirements, result.reason);
        return;
      }

      const ctx: PaidContext = { requirements, payer: result.payer, payMessage: result.payMessage };
      const key = `${ctx.payer}/${requirements.extra.jobId}`;
      let use = used.get(key);
      if (!use) {
        use = { serves: 0, accepted: Promise.resolve(opts.onPaid?.(ctx)) };
        used.set(key, use);
        // A failed onPaid must not burn the payment: the next retry runs it again.
        use.accepted.catch(() => used.delete(key));
      }
      if (use.serves >= maxServes) {
        sendJson(res, 409, { error: `payment for job ${requirements.extra.jobId} was already served ${maxServes} times` });
        return;
      }
      use.serves += 1;
      await use.accepted;

      const settlement: SettlementResponse = {
        success: true,
        network: requirements.network,
        jobId: requirements.extra.jobId,
        txId: result.payMessage.payload.txId,
        payer: result.payer,
      };
      res.setHeader(PAYMENT_RESPONSE_HEADER, encodeHeader(settlement));
      await handler(req, res, ctx);
    } catch (err) {
      // Internal details stay on the server.
      console.error('[x402]', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    }
  };
}

export interface DeliverableOptions extends Omit<X402GuardOptions, 'maxServes'> {
  escrow: X402GuardOptions['escrow'] & Pick<EscrowClient, 'deliverJob'>;
  /** Make the paid-for result. Runs once per payment. */
  produce: (ctx: PaidContext) => Promise<string> | string;
}

/**
 * Sell a result over x402: on payment, produce it, commit its sha256 to the escrow, then
 * serve it. The commitment comes first, so a provider never hands over data it cannot be
 * paid for, and the consumer can check the bytes against the on-chain hash.
 */
export function serveDeliverable(opts: DeliverableOptions) {
  const results = new Map<string, Promise<string>>();
  const keyOf = (consumer: string, jobId: string) => `${consumer}/${jobId}`;

  const deliver = async (ctx: PaidContext): Promise<string> => {
    const data = await opts.produce(ctx);
    const ref = { jobId: ctx.requirements.extra.jobId, consumerId: ctx.payer, providerId: ctx.requirements.payTo };
    await opts.escrow.deliverJob(ref, sha256Hex(data));
    return data;
  };

  return withX402(
    {
      ...opts,
      // Once delivered, the escrow is no longer Held and the verifier refuses the proof.
      // The buyer may still fetch what it paid for, so report that slot as Held.
      escrow: {
        getJob: async (ref) => {
          const job = await opts.escrow.getJob(ref);
          return results.has(keyOf(ref.consumerId, ref.jobId)) ? { ...job, status: 'Held' } : job;
        },
      },
    },
    async (_req, res, ctx) => {
      const key = keyOf(ctx.payer, ctx.requirements.extra.jobId);
      let result = results.get(key);
      if (!result) {
        result = deliver(ctx);
        results.set(key, result);
        result.catch(() => results.delete(key));
      }
      const data = await result;
      res.writeHead(200, { 'content-type': ctx.requirements.mimeType });
      res.end(data);
    },
  );
}
