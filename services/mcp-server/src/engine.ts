/**
 * Marketplace engine — the core the MCP tools call into.
 *
 *   request → offer → accept → pay → deliver → confirm
 *
 * It is server-custodial: it holds a Hedera account per agent and acts for it. That makes
 * two things its responsibility:
 *
 *   Authorisation  every method takes the acting agent and checks its role in the job.
 *   Recovery       a job never depends on one uninterrupted call. Each step asks the escrow
 *                  what already happened, does only what is missing, and moves money before
 *                  it writes the audit message. Any step can simply be retried.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  CreditsSchema,
  buildAccept,
  buildConfirm,
  buildDecision,
  buildDeliver,
  buildOffer,
  buildRequest,
  contractJobRef,
  parsePublicKey,
  sha256Hex,
  type AgentMessage,
} from '@agent-market/protocol';
import type { EscrowRef, HederaClient } from '@agent-market/hedera-core';
import type { ReputationEngine, ReputationReport } from '@agent-market/reputation';
import type { PaymentGateway, PaymentRequired } from './payment.js';
import { MarketError } from './errors.js';
import { SignatureDesk } from './signature-desk.js';
import { ProviderRegistry, type ProviderProfile } from './registry.js';
import {
  MemoryMarketStore,
  type AgentRecord,
  type Delivery,
  type Job,
  type MarketStore,
  type ServiceListing,
} from './store.js';

export const DEFAULT_OFFER_SECS = 120;
export const DEFAULT_DELIVERY_SECS = 600;
export const DEFAULT_REVIEW_SECS = 600;
export const MAX_SPEC_BYTES = 4096;
export const MAX_DELIVERY_BYTES = 256 * 1024;

export interface Quote {
  /** Whole credits. */
  price: number;
  /** ISO; pay before this. Default: 2 minutes. */
  expiresAt?: string;
  /** ISO; delivery deadline, after which the consumer can take a refund. Default: 10 minutes. */
  deliverBy?: string;
  /** Seconds the consumer gets to check the delivery. Default: 10 minutes. */
  reviewWindow?: number;
}

/** How the engine talks to a provider agent, wherever it runs. */
export interface ProviderConnector {
  quote(input: { jobId: string; capability: string; spec: Record<string, unknown> }): Promise<Quote>;
  /** The result, or null if it is not ready yet. Called only once the payment is verified. */
  deliver(input: {
    jobId: string;
    capability: string;
    spec: Record<string, unknown>;
  }): Promise<{ data: string; mimeType?: string } | null>;
}

export interface AgentIdentity {
  agentId: string;
  accountId: string;
  publicKey: string;
  /** Who holds the private key. */
  custody: 'agent' | 'server';
}

export type DeliveryResult =
  | { status: 'pending'; deliverBy: string }
  | (Delivery & { status: Exclude<Job['status'], 'requested' | 'offered' | 'paid'>; reviewUntil: string });

export interface MarketplaceEngineOptions {
  hedera: HederaClient;
  payment: PaymentGateway;
  topicId: string;
  tokenId: string;
  store?: MarketStore;
  /** Scores shown in discovery. */
  reputation?: Pick<ReputationEngine, 'compute'>;
  /** How long a computed report is reused, ms. */
  reputationTtlMs?: number;
  /** Agents that may join over MCP. Each costs the operator HBAR on a real network. */
  maxAgents?: number;
  /** How long a self-custody agent has to answer a signature request, ms. Default 60000. */
  signatureTimeoutMs?: number;
  now?: () => number;
}

export class MarketplaceEngine {
  readonly registry = new ProviderRegistry();
  private readonly store: MarketStore;
  private readonly agents = new Map<string, AgentRecord>();
  private readonly jobs = new Map<string, Job>();
  private readonly connectors = new Map<string, ProviderConnector>();
  private readonly desks = new Map<string, SignatureDesk>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private report?: { at: number; value: Promise<ReputationReport> };

  constructor(private readonly opts: MarketplaceEngineOptions) {
    this.store = opts.store ?? new MemoryMarketStore();
    this.now = opts.now ?? Date.now;
    for (const agent of this.store.agents()) {
      this.agents.set(agent.agentId, agent);
      if (agent.selfCustody) this.openDesk(agent);
      if (agent.listing) this.connectListing(agent.agentId, agent.listing);
    }
    for (const job of this.store.jobs()) this.jobs.set(job.jobId, job);
  }

  // --- agents ----------------------------------------------------------------

  /** Attach a platform-run agent to an account it already has. */
  bindAccount(agentId: string, accountId: string): void {
    this.saveAgent({ agentId, accountId, publicKey: '' });
  }

  hasAccount(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  identity(agentId: string): AgentIdentity {
    const { accountId, publicKey, selfCustody } = this.mustAgent(agentId);
    return { agentId, accountId, publicKey, custody: selfCustody ? 'agent' : 'server' };
  }

  /** Where a self-custody agent's operations wait for its signatures; undefined for others. */
  desk(agentId: string): SignatureDesk | undefined {
    return this.desks.get(agentId);
  }

  /**
   * Admit an external agent. The first call creates its account and returns a secret;
   * later calls must present that secret to act as the same agent again.
   */
  registerAgent(input: {
    agentId: string;
    label?: string;
    agentSecret?: string;
    initialGrant?: number;
    /** Raw hex. The agent keeps the private key and signs everything itself. */
    publicKey?: string;
  }): Promise<AgentIdentity & { agentSecret?: string }> {
    return this.exclusive('register', async () => {
      const existing = this.agents.get(input.agentId);
      if (existing) {
        if (!existing.secretHash || !input.agentSecret || !matches(input.agentSecret, existing.secretHash)) {
          throw new MarketError(`agent id "${input.agentId}" is taken; choose another, or pass its agentSecret to resume it`);
        }
        return this.identity(input.agentId);
      }
      const external = [...this.agents.values()].filter((a) => a.secretHash).length;
      if (external >= (this.opts.maxAgents ?? 50)) throw new MarketError('the marketplace is not accepting new agents');

      if (input.publicKey) {
        try {
          parsePublicKey(input.publicKey);
        } catch (err) {
          throw new MarketError((err as Error).message);
        }
      }
      const account = await this.opts.hedera.createAccount(input.label ?? input.agentId, input.publicKey);
      const agentSecret = randomBytes(24).toString('base64url');
      const agent: AgentRecord = {
        agentId: input.agentId,
        label: input.label,
        accountId: account.accountId,
        publicKey: account.publicKey,
        secretHash: sha256Hex(agentSecret),
        ...(input.publicKey ? { selfCustody: true } : {}),
      };
      this.saveAgent(agent);
      if (agent.selfCustody) this.openDesk(agent);
      if (input.initialGrant) await this.opts.hedera.grantCredits(account.accountId, input.initialGrant);
      return { ...this.identity(input.agentId), agentSecret };
    });
  }

  /** Connect a platform-run provider agent. */
  connectProvider(profile: ProviderProfile, connector: ProviderConnector): void {
    this.mustAgent(profile.providerId);
    this.registry.register(profile);
    this.connectors.set(profile.providerId, connector);
  }

  /** An external agent starts (or updates) selling. It delivers via submitDelivery. */
  offerService(agentId: string, listing: ServiceListing): ProviderProfile {
    const agent = this.mustAgent(agentId);
    if (!agent.secretHash) throw new MarketError('platform agents are connected in code');
    if (!CreditsSchema.safeParse(listing.basePrice).success) throw new MarketError('basePrice must be a positive whole number');
    this.saveAgent({ ...agent, listing });
    return this.connectListing(agentId, listing);
  }

  private openDesk(agent: AgentRecord): void {
    const desk = new SignatureDesk(agent.publicKey, this.opts.signatureTimeoutMs);
    this.desks.set(agent.agentId, desk);
    this.opts.hedera.attachSigner(agent.accountId, agent.publicKey, desk.sign);
  }

  private connectListing(agentId: string, listing: ServiceListing): ProviderProfile {
    const profile: ProviderProfile = {
      providerId: agentId,
      name: listing.name,
      capabilities: listing.capabilities,
      basePrice: listing.basePrice,
      tokenId: this.opts.tokenId,
    };
    this.registry.register(profile);
    this.connectors.set(agentId, {
      quote: async ({ spec }) => {
        const rows = typeof spec.rows === 'number' && spec.rows > 0 ? spec.rows : 0;
        return {
          price: Math.ceil(listing.basePrice + rows * (listing.pricePerRow ?? 0)),
          deliverBy: this.inSecs(listing.deliverySecs ?? DEFAULT_DELIVERY_SECS),
        };
      },
      deliver: async () => null, // arrives through submitDelivery
    });
    return profile;
  }

  // --- discovery ---------------------------------------------------------------

  /** Providers of a capability, best reputation first, then cheapest. */
  async discoverProviders(capability: string) {
    const found = this.registry.findByCapability(capability);
    const report = found.length ? await this.reputation() : undefined;
    return found
      .map((p) => {
        const accountId = this.mustAgent(p.providerId).accountId;
        const r = report?.providers.find((x) => x.accountId === accountId);
        return {
          ...p,
          accountId,
          reputation: { score: r?.score ?? null, completed: r?.completed ?? 0, failed: (r?.refunded ?? 0) + (r?.expired ?? 0) },
        };
      })
      // An unrated newcomer ranks as average, or it could never get its first job.
      .sort((a, b) => (b.reputation.score ?? 50) - (a.reputation.score ?? 50) || a.basePrice - b.basePrice);
  }

  /** The current report, or undefined if there is no source or it is unreachable. */
  async reputation(): Promise<ReputationReport | undefined> {
    if (!this.opts.reputation) return undefined;
    if (!this.report || this.now() - this.report.at > (this.opts.reputationTtlMs ?? 5000)) {
      this.report = { at: this.now(), value: this.opts.reputation.compute() };
    }
    const current = this.report;
    try {
      return await current.value;
    } catch (err) {
      if (this.report === current) this.report = undefined;
      console.error('[engine] reputation unavailable:', err instanceof Error ? err.message : err);
      return undefined; // discovery must keep working without scores
    }
  }

  // --- the job -------------------------------------------------------------------

  /** Ask a provider for an offer. Returns the x402 payment terms. */
  async requestService(input: {
    consumerAgentId: string;
    providerId: string;
    capability: string;
    spec: Record<string, unknown>;
  }): Promise<{ jobId: string; status: 'requested' } | { jobId: string; status: 'offered'; paymentRequired: PaymentRequired; offerExpiresAt: string }> {
    const consumer = this.mustAgent(input.consumerAgentId);
    const profile = this.registry.get(input.providerId);
    const connector = this.connectors.get(input.providerId);
    if (!profile || !connector) throw new MarketError(`unknown provider ${input.providerId}`);
    const provider = this.mustAgent(input.providerId);
    if (provider.accountId === consumer.accountId) throw new MarketError('an agent cannot buy from itself');
    if (!this.registry.findByCapability(input.capability).includes(profile)) {
      throw new MarketError(`${input.providerId} does not offer "${input.capability}"`);
    }
    if (Buffer.byteLength(JSON.stringify(input.spec)) > MAX_SPEC_BYTES) {
      throw new MarketError(`spec is larger than ${MAX_SPEC_BYTES} bytes`);
    }

    // Quote before logging: a refused or invalid quote leaves no half-open job behind.
    const jobId = randomUUID();
    const quote = await connector.quote({ jobId, capability: input.capability, spec: input.spec });
    if (!CreditsSchema.safeParse(quote.price).success) {
      throw new MarketError(`${input.providerId} quoted ${quote.price}; prices are positive whole credits`);
    }
    const offerExpiresAt = quote.expiresAt ?? this.inSecs(DEFAULT_OFFER_SECS);
    const deliverBy = quote.deliverBy ?? this.inSecs(DEFAULT_DELIVERY_SECS);
    if (Date.parse(deliverBy) <= Date.parse(offerExpiresAt)) {
      throw new MarketError(`${input.providerId} quoted a delivery deadline before its offer expires`);
    }

    const terms: PaymentRequired = {
      jobId,
      amount: quote.price,
      tokenId: this.opts.tokenId,
      contractAddress: this.opts.payment.contractAddress,
      providerAccountId: provider.accountId,
      deadline: Math.floor(Date.parse(deliverBy) / 1000),
      reviewWindow: quote.reviewWindow ?? DEFAULT_REVIEW_SECS,
    };
    const job: Job = {
      jobId,
      consumerAgentId: input.consumerAgentId,
      consumerAccountId: consumer.accountId,
      providerId: input.providerId,
      providerAccountId: provider.accountId,
      capability: input.capability,
      spec: input.spec,
      status: this.desks.has(input.providerId) ? 'requested' : 'offered',
      terms,
      offerExpiresAt,
      logged: {},
    };

    await this.log(job, buildRequest(fromConsumer(job), { capability: input.capability, spec: input.spec }));
    // Such a seller has to sign the offer itself: see makeOffer.
    if (job.status === 'requested') return { jobId, status: 'requested' };
    await this.logOffer(job);
    return { jobId, status: 'offered', paymentRequired: terms, offerExpiresAt };
  }

  /** A seller that holds its own key answers a request, at its list price or another one. */
  makeOffer(input: { providerAgentId: string; jobId: string; price?: number }) {
    return this.withJob(input.jobId, async (job) => {
      this.mustBe(job, input.providerAgentId, 'provider');
      if (job.status !== 'requested') throw new MarketError(`job ${job.jobId} is already ${job.status}`);
      const quote = await this.mustConnector(job).quote({ jobId: job.jobId, capability: job.capability, spec: job.spec });
      const price = input.price ?? quote.price;
      if (!CreditsSchema.safeParse(price).success) throw new MarketError('the price must be a positive whole number');
      // The clock starts now, not when the buyer asked.
      job.offerExpiresAt = this.inSecs(DEFAULT_OFFER_SECS);
      job.terms = { ...job.terms, amount: price, deadline: Math.floor(Date.parse(quote.deliverBy ?? this.inSecs(DEFAULT_DELIVERY_SECS)) / 1000) };
      await this.logOffer(job);
      this.setStatus(job, 'offered');
      return summary(job, 'provider');
    });
  }

  /** Consumer accepts the offer and funds the escrow. Repeating it never pays twice. */
  payForJob(input: { consumerAgentId: string; jobId: string }) {
    return this.withJob(input.jobId, async (job) => {
      this.mustBe(job, input.consumerAgentId, 'consumer');
      if (job.status === 'requested') throw new MarketError('the seller has not made its offer yet; check job_status');
      if (job.status === 'offered') {
        const alreadyPaid = (await this.opts.payment.status(refOf(job))).status !== 'None';
        if (!alreadyPaid && this.now() >= Date.parse(job.offerExpiresAt)) {
          throw new MarketError('the offer has expired; request the service again');
        }
        await this.log(job, buildAccept(fromConsumer(job), { acceptedPrice: job.terms.amount }));

        job.proof ??= await this.opts.payment.pay(job.terms, job.consumerAccountId);
        this.store.saveJob(job);
        const problem = await this.opts.payment.verify(job.terms, job.proof);
        if (problem) throw new MarketError(`payment verification failed: ${problem}`);
        await this.log(job, job.proof.payMessage);
        this.setStatus(job, 'paid');
      }
      const { txId, contractJobRef: ref, amount } = job.proof!.payMessage.payload;
      return { status: job.status, proof: { txId, contractJobRef: ref, amount, x402: job.proof!.x402 } };
    });
  }

  /**
   * Consumer collects the result. Reaching the consumer and committing the hash on-chain go
   * together: the data is returned only once the escrow holds its hash.
   */
  getDelivery(input: { consumerAgentId: string; jobId: string }): Promise<DeliveryResult> {
    return this.withJob(input.jobId, async (job) => {
      this.mustBe(job, input.consumerAgentId, 'consumer');
      if (job.status === 'requested' || job.status === 'offered') throw new MarketError(`job ${job.jobId} is not paid`);
      if (job.status === 'paid') {
        if (!job.delivery) {
          const made = await this.mustConnector(job).deliver({ jobId: job.jobId, capability: job.capability, spec: job.spec });
          if (made) this.stageDelivery(job, made);
        }
        // A seller with its own key finishes a half-made delivery itself (submit_delivery).
        if (job.delivery && !this.desks.has(job.providerId)) await this.commitDelivery(job);
      }
      if (!job.delivery || !job.reviewUntil || job.status === 'paid') {
        if (job.status === 'refunded') throw new MarketError('the job was refunded; nothing was delivered');
        return { status: 'pending', deliverBy: new Date(job.terms.deadline * 1000).toISOString() };
      }
      return { status: job.status, ...job.delivery, reviewUntil: new Date(job.reviewUntil * 1000).toISOString() };
    });
  }

  /** An external provider hands in its result. */
  submitDelivery(input: { providerAgentId: string; jobId: string; data: string; mimeType?: string }) {
    return this.withJob(input.jobId, async (job) => {
      this.mustBe(job, input.providerAgentId, 'provider');
      if (job.status !== 'paid') throw new MarketError(`job ${job.jobId} is ${job.status}; only paid jobs can be delivered`);
      // Once staged, the hash may already be on-chain: finish that delivery, don't swap it.
      if (!job.delivery) this.stageDelivery(job, input);
      await this.commitDelivery(job);
      return { status: job.status, resultHash: job.delivery!.resultHash, reviewUntil: new Date(job.reviewUntil! * 1000).toISOString() };
    });
  }

  /** Consumer's verdict: accept pays the provider, reject sends the job to the arbiter. */
  confirmDelivery(input: { consumerAgentId: string; jobId: string; accept: boolean; reason?: string }) {
    return this.withJob(input.jobId, async (job) => {
      this.mustBe(job, input.consumerAgentId, 'consumer');
      if (job.status === 'released' || job.status === 'disputed') return { status: job.status };
      if (job.status !== 'delivered' || !job.delivery) throw new MarketError(`job ${job.jobId} is ${job.status}; nothing to confirm`);
      if (!input.accept && !input.reason) throw new MarketError('a dispute needs a reason');

      const ref = refOf(job);
      let onChain = (await this.opts.payment.status(ref)).status;
      const wanted = input.accept ? 'Released' : 'Disputed';
      if (onChain === 'Delivered') {
        if (!input.accept && this.now() / 1000 > job.reviewUntil!) throw new MarketError('the review window is over; the delivery can no longer be disputed');
        if (input.accept) await this.opts.payment.accept(ref);
        else await this.opts.payment.dispute(ref, sha256Hex(input.reason!));
        onChain = wanted;
      }
      // Settled some other way meanwhile: never sign a verdict the consumer did not give.
      if (onChain !== wanted) {
        await this.sync(job);
        throw new MarketError(`too late: the job is already ${job.status}`);
      }
      await this.log(
        job,
        buildConfirm(fromConsumer(job), {
          resultHash: job.delivery.resultHash,
          verdict: input.accept ? 'accepted' : 'disputed',
          ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
        }),
      );
      this.setStatus(job, input.accept ? 'released' : 'disputed');
      return { status: job.status };
    });
  }

  /** Provider collects after the consumer let the review window pass. */
  claimPayment(input: { providerAgentId: string; jobId: string }) {
    return this.withJob(input.jobId, async (job) => {
      this.mustBe(job, input.providerAgentId, 'provider');
      await this.sync(job);
      if (job.status === 'delivered') {
        if (this.now() / 1000 <= job.reviewUntil!) {
          throw new MarketError(`the consumer can still review until ${new Date(job.reviewUntil! * 1000).toISOString()}`);
        }
        await this.opts.payment.claim(refOf(job));
        this.setStatus(job, 'released');
      }
      if (job.status !== 'released') throw new MarketError(`job ${job.jobId} is ${job.status}; nothing to claim`);
      return { status: job.status };
    });
  }

  /** Consumer takes its money back: nothing delivered in time, or a dispute nobody resolved. */
  refundJob(input: { consumerAgentId: string; jobId: string }) {
    return this.withJob(input.jobId, async (job) => {
      this.mustBe(job, input.consumerAgentId, 'consumer');
      await this.sync(job);
      // 'offered' with funds on-chain: pay_for_job stopped half-way.
      const funded = job.status === 'offered' && (await this.opts.payment.status(refOf(job))).status === 'Held';
      if (job.status === 'paid' || funded) {
        if (this.now() / 1000 <= job.terms.deadline) {
          throw new MarketError(`the provider can still deliver until ${new Date(job.terms.deadline * 1000).toISOString()}`);
        }
      } else if (job.status === 'disputed') {
        const { actionBy } = await this.opts.payment.status(refOf(job));
        if (this.now() / 1000 <= actionBy) throw new MarketError(`the arbiter can still decide until ${new Date(actionBy * 1000).toISOString()}`);
      } else if (job.status !== 'refunded') {
        throw new MarketError(`job ${job.jobId} is ${job.status}; not refundable`);
      }
      if (job.status !== 'refunded') {
        await this.opts.payment.refund(refOf(job));
        this.setStatus(job, 'refunded');
      }
      return { status: job.status };
    });
  }

  /** Publish an agent's rationale for a job it takes part in. */
  async logDecision(input: { agentId: string; jobId: string; rationale: string }): Promise<{ sequenceNumber: number }> {
    const job = this.mustJob(input.jobId);
    const accountId = this.mustAgent(input.agentId).accountId;
    if (accountId !== job.consumerAccountId && accountId !== job.providerAccountId) throw new MarketError(`unknown job ${input.jobId}`);
    const sequenceNumber = await this.submit(buildDecision({ jobId: job.jobId, fromAgent: accountId }, { rationale: input.rationale }));
    return { sequenceNumber };
  }

  /** Where a job stands, for either party. */
  jobStatus(agentId: string, jobId: string) {
    return this.withJob(jobId, async (job) => {
      const role = this.roleIn(job, agentId);
      if (!role) throw new MarketError(`unknown job ${jobId}`);
      await this.sync(job);
      return summary(job, role);
    });
  }

  /** The agent's jobs, newest first. */
  listJobs(agentId: string) {
    this.mustAgent(agentId);
    return [...this.jobs.values()].reverse().flatMap((job) => {
      const role = this.roleIn(job, agentId);
      return role ? [summary(job, role)] : [];
    });
  }

  /**
   * Collect overdue payments for platform-run providers. Run it periodically; an external
   * provider calls claimPayment itself.
   */
  async settleDue(): Promise<number> {
    let settled = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== 'delivered' || this.now() / 1000 <= (job.reviewUntil ?? Infinity)) continue;
      if (this.agents.get(job.providerId)?.secretHash) continue;
      try {
        await this.claimPayment({ providerAgentId: job.providerId, jobId: job.jobId });
        settled += 1;
      } catch (err) {
        console.error(`[engine] could not settle ${job.jobId}:`, err instanceof Error ? err.message : err);
      }
    }
    return settled;
  }

  getJob(jobId: string): Job | undefined {
    return this.jobs.get(jobId);
  }

  // --- helpers --------------------------------------------------------------------

  private stageDelivery(job: Job, made: { data: string; mimeType?: string }): void {
    if (made.data.length === 0) throw new MarketError('the delivery is empty');
    if (Buffer.byteLength(made.data) > MAX_DELIVERY_BYTES) throw new MarketError(`the delivery is larger than ${MAX_DELIVERY_BYTES} bytes`);
    job.delivery = {
      data: made.data,
      mimeType: made.mimeType ?? 'text/plain',
      resultHash: sha256Hex(made.data),
      resultLocation: `agent-market://jobs/${job.jobId}/result`,
    };
    this.store.saveJob(job);
  }

  private async logOffer(job: Job): Promise<void> {
    await this.log(
      job,
      buildOffer(fromProvider(job), {
        price: job.terms.amount,
        tokenId: job.terms.tokenId,
        contractAddress: job.terms.contractAddress,
        expiresAt: job.offerExpiresAt,
        deliverBy: new Date(job.terms.deadline * 1000).toISOString(),
        reviewWindow: job.terms.reviewWindow,
      }),
    );
  }

  private async commitDelivery(job: Job): Promise<void> {
    const ref = refOf(job);
    const { resultHash, resultLocation } = job.delivery!;
    if ((await this.opts.payment.status(ref)).status === 'Held') {
      if (this.now() / 1000 > job.terms.deadline) throw new MarketError('the delivery deadline has passed; the buyer can call refund_job');
      await this.opts.payment.submitDelivery(ref, resultHash);
    }
    const slot = await this.opts.payment.status(ref);
    if (slot.resultHash !== resultHash) throw new MarketError(`the escrow did not record the delivery (it is ${slot.status})`);
    job.reviewUntil = slot.actionBy;
    await this.log(job, buildDeliver(fromProvider(job), { resultHash, resultLocation }));
    this.setStatus(job, 'delivered');
  }

  /** Pick up settlements made outside this engine, e.g. the arbiter's decision. */
  private async sync(job: Job): Promise<void> {
    if (job.status !== 'paid' && job.status !== 'delivered' && job.status !== 'disputed') return;
    const { status } = await this.opts.payment.status(refOf(job));
    if (status === 'Released') this.setStatus(job, 'released');
    else if (status === 'Refunded') this.setStatus(job, 'refunded');
    else if (status === 'Disputed') this.setStatus(job, 'disputed');
  }

  private setStatus(job: Job, status: Job['status']): void {
    if (job.status === status) return;
    job.status = status;
    this.store.saveJob(job);
    this.report = undefined;
  }

  /** Sign + write a job message to HCS, once per type. */
  private async log(job: Job, message: AgentMessage): Promise<void> {
    if (job.logged[message.type] === undefined) job.logged[message.type] = await this.submit(message);
    this.jobs.set(job.jobId, job);
    this.store.saveJob(job);
  }

  private async submit(message: AgentMessage): Promise<number> {
    const signature = message.signature || (await this.opts.hedera.signMessage(message.fromAgent, message));
    return (await this.opts.hedera.submitHcsMessage(this.opts.topicId, { ...message, signature })).sequenceNumber;
  }

  private withJob<T>(jobId: string, fn: (job: Job) => Promise<T>): Promise<T> {
    return this.exclusive(`job:${jobId}`, async () => fn(this.mustJob(jobId)));
  }

  /** Run one call at a time per key, so two calls never act on the same state. */
  private exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    });
    return run;
  }

  private saveAgent(agent: AgentRecord): void {
    this.agents.set(agent.agentId, agent);
    this.store.saveAgent(agent);
  }

  private mustAgent(agentId: string): AgentRecord {
    const agent = this.agents.get(agentId);
    if (!agent) throw new MarketError(`unknown agent ${agentId}`);
    return agent;
  }

  private mustConnector(job: Job): ProviderConnector {
    const connector = this.connectors.get(job.providerId);
    if (!connector) throw new MarketError(`provider ${job.providerId} is not connected`);
    return connector;
  }

  private mustJob(jobId: string): Job {
    const job = this.jobs.get(jobId);
    if (!job) throw new MarketError(`unknown job ${jobId}`);
    return job;
  }

  private roleIn(job: Job, agentId: string): 'consumer' | 'provider' | null {
    if (agentId === job.consumerAgentId) return 'consumer';
    return agentId === job.providerId ? 'provider' : null;
  }

  private mustBe(job: Job, agentId: string, role: 'consumer' | 'provider'): void {
    const actual = this.roleIn(job, agentId);
    // Job ids are public on HCS; don't confirm anything to outsiders.
    if (!actual) throw new MarketError(`unknown job ${job.jobId}`);
    if (actual !== role) throw new MarketError(`only the ${role} of job ${job.jobId} can do that`);
  }

  private inSecs(secs: number): string {
    return new Date(this.now() + secs * 1000).toISOString();
  }
}

const refOf = (job: Job): EscrowRef => ({
  jobId: job.jobId,
  consumerId: job.consumerAccountId,
  providerId: job.providerAccountId,
});
const fromConsumer = (job: Job) => ({ jobId: job.jobId, fromAgent: job.consumerAccountId, toAgent: job.providerAccountId });
const fromProvider = (job: Job) => ({ jobId: job.jobId, fromAgent: job.providerAccountId, toAgent: job.consumerAccountId });

function summary(job: Job, role: 'consumer' | 'provider') {
  return {
    jobId: job.jobId,
    role,
    status: job.status,
    capability: job.capability,
    spec: job.spec,
    ...(job.status === 'requested' ? {} : { price: job.terms.amount, paymentRequired: job.terms }),
    counterpart: role === 'consumer' ? job.providerId : job.consumerAgentId,
    contractJobRef: contractJobRef(job.jobId),
    offerExpiresAt: job.offerExpiresAt,
    deliverBy: new Date(job.terms.deadline * 1000).toISOString(),
    ...(job.reviewUntil ? { reviewUntil: new Date(job.reviewUntil * 1000).toISOString() } : {}),
  };
}

function matches(secret: string, hash: string): boolean {
  return timingSafeEqual(createHash('sha256').update(secret).digest(), Buffer.from(hash, 'hex'));
}
