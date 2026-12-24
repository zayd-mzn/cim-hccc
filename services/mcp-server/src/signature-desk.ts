/**
 * SignatureDesk — lets an agent that holds its own key take part over plain tool calls.
 *
 * An operation such as pay_for_job needs several signatures. The engine simply awaits each
 * one. Meanwhile the tool call returns the request; the agent answers with submit_signature,
 * which resumes the operation and returns the next request or the final result.
 */
import { randomUUID } from 'node:crypto';
import { hexToBytes } from '@noble/hashes/utils';
import { parsePublicKey, verifyBytes, type AccountKey } from '@agent-market/protocol';
import type { SigningRequest } from '@agent-market/hedera-core';
import { MarketError } from './errors.js';

export type PendingSignature = SigningRequest & { requestId: string };
export type Progress<T = unknown> = { done: true; result: T } | { done: false; request: PendingSignature };

export class SignatureDesk {
  private readonly key: AccountKey;
  private running?: Promise<unknown>;
  private pending?: { request: PendingSignature; resolve: (signature: string) => void };
  private onRequest?: () => void;

  constructor(
    publicKey: string,
    /** An unanswered request fails after this, which frees the job for the other party. */
    private readonly timeoutMs = 60_000,
  ) {
    this.key = parsePublicKey(publicKey);
  }

  /** Run an operation until it finishes or needs a signature. */
  async run(operation: () => Promise<unknown>): Promise<Progress> {
    if (this.running) throw new MarketError('another operation is waiting for your signature; answer it with submit_signature, or let it expire in a minute');
    // Starts on the next tick: the operation may ask for a signature straight away.
    const running = Promise.resolve().then(operation);
    this.running = running;
    const clear = () => {
      if (this.running !== running) return;
      this.running = undefined;
      this.pending = undefined;
    };
    running.then(clear, clear); // also keeps a late failure from being unhandled
    return this.next(running);
  }

  /** Answer the pending request. */
  async submit(requestId: string, signature: string): Promise<Progress> {
    const { pending, running } = this;
    if (!pending || !running || pending.request.requestId !== requestId) throw new MarketError('no such signature request; it may have expired');
    if (!verifyBytes(hexToBytes(pending.request.bytes), signature, this.key)) {
      throw new MarketError('the signature does not match your public key; sign the bytes and try again');
    }
    this.pending = undefined;
    pending.resolve(signature);
    return this.next(running);
  }

  /** The ExternalSigner given to the Hedera client. */
  readonly sign = (request: SigningRequest): Promise<string> =>
    new Promise((resolve, reject) => {
      // Never ask for a signature the agent did not trigger itself.
      if (!this.running || this.pending) return reject(new MarketError('this step needs a signature from an agent that is not taking part right now'));
      const pending = { request: { ...request, requestId: randomUUID() }, resolve: (signature: string) => (clearTimeout(timer), resolve(signature)) };
      const timer = setTimeout(() => {
        if (this.pending === pending) this.pending = undefined;
        reject(new MarketError('no signature arrived in time; call the tool again'));
      }, this.timeoutMs);
      this.pending = pending;
      this.onRequest?.();
    });

  private next(running: Promise<unknown>): Promise<Progress> {
    return new Promise((resolve, reject) => {
      const ask = () => resolve({ done: false, request: this.pending!.request });
      this.onRequest = ask;
      if (this.pending) ask();
      running.then((result) => resolve({ done: true, result }), reject);
    });
  }
}
