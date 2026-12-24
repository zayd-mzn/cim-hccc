/**
 * In-memory EscrowClient: same rules and error messages as AgentEscrow.sol, no network.
 * Moves balances on the InMemoryHederaClient and records the events the contract would emit.
 */
import {
  STATUS_NAMES,
  assertCredits,
  jobRef,
  type EscrowClient,
  type EscrowEvent,
  type EscrowEventKind,
  type EscrowJob,
  type EscrowRef,
  type EscrowTxResult,
  type FundInput,
} from './escrow.js';
import type { InMemoryHederaClient } from './in-memory-client.js';

const MAX_REVIEW_WINDOW = 30 * 86_400;
const ARBITRATION_WINDOW = 7 * 86_400;

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export class InMemoryEscrowClient implements EscrowClient {
  readonly escrowAddress = '0.0.999999';
  /** Everything the contract would have logged, in order. */
  readonly events: EscrowEvent[] = [];
  private readonly jobs = new Map<string, EscrowJob>();
  private txCount = 0;

  constructor(
    private readonly hedera: InMemoryHederaClient,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  async fundJob(input: FundInput): Promise<EscrowTxResult> {
    await this.hedera.authorize(input.consumerId, { contractId: this.escrowAddress, function: 'fund', jobRef: jobRef(input.jobId), provider: input.providerId, amount: input.amount, deadline: input.deadline, reviewWindow: input.reviewWindow });
    const key = keyOf(input);
    check(!this.jobs.has(key), 'job exists');
    assertCredits(input.amount);
    check(input.providerId !== '' && input.providerId !== input.consumerId, 'bad provider');
    check(input.deadline > this.now(), 'deadline in past');
    check(input.reviewWindow > 0 && input.reviewWindow <= MAX_REVIEW_WINDOW, 'bad review window');
    await this.hedera.transferToken(input.consumerId, this.escrowAddress, input.amount);
    const job: EscrowJob = {
      provider: input.providerId,
      amount: input.amount,
      deadline: input.deadline,
      reviewWindow: input.reviewWindow,
      actionBy: 0,
      status: 'Held',
      resultHash: '',
    };
    this.jobs.set(key, job);
    return this.emit('JobFunded', input, job);
  }

  async deliverJob(ref: EscrowRef, resultHash: string): Promise<EscrowTxResult> {
    await this.hedera.authorize(ref.providerId, { contractId: this.escrowAddress, function: 'deliver', jobRef: jobRef(ref.jobId), resultHash });
    const job = this.mustJob(ref);
    check(job.status === 'Held', 'not held');
    check(ref.providerId === job.provider, 'only provider');
    check(this.now() <= job.deadline, 'deadline passed');
    check(/[1-9a-f]/i.test(resultHash.replace(/^0x/, '')), 'empty hash');
    job.status = 'Delivered';
    job.resultHash = resultHash.replace(/^0x/, '');
    job.actionBy = this.now() + job.reviewWindow;
    return this.emit('JobDelivered', ref, job);
  }

  async acceptJob(ref: EscrowRef): Promise<EscrowTxResult> {
    await this.hedera.authorize(ref.consumerId, { contractId: this.escrowAddress, function: 'accept', jobRef: jobRef(ref.jobId) });
    const job = this.mustJob(ref);
    check(job.status === 'Delivered', 'not delivered');
    return this.release(ref, job);
  }

  async claimJob(ref: EscrowRef): Promise<EscrowTxResult> {
    await this.hedera.authorize(ref.providerId, { contractId: this.escrowAddress, function: 'claim', jobRef: jobRef(ref.jobId) });
    const job = this.mustJob(ref);
    check(job.status === 'Delivered', 'not delivered');
    check(ref.providerId === job.provider, 'only provider');
    check(this.now() > job.actionBy, 'review not over');
    return this.release(ref, job);
  }

  async disputeJob(ref: EscrowRef, _reasonHash: string): Promise<EscrowTxResult> {
    await this.hedera.authorize(ref.consumerId, { contractId: this.escrowAddress, function: 'dispute', jobRef: jobRef(ref.jobId) });
    const job = this.mustJob(ref);
    check(job.status === 'Delivered', 'not delivered');
    check(this.now() <= job.actionBy, 'review over');
    job.status = 'Disputed';
    job.actionBy = this.now() + ARBITRATION_WINDOW;
    return this.emit('JobDisputed', ref, job);
  }

  async resolveJob(ref: EscrowRef, payProvider: boolean): Promise<EscrowTxResult> {
    const job = this.mustJob(ref);
    check(job.status === 'Disputed', 'not disputed');
    return payProvider ? this.release(ref, job) : this.giveBack(ref, job);
  }

  async refundJob(ref: EscrowRef): Promise<EscrowTxResult> {
    await this.hedera.authorize(ref.consumerId, { contractId: this.escrowAddress, function: 'refund', jobRef: jobRef(ref.jobId) });
    const job = this.mustJob(ref);
    if (job.status === 'Disputed') {
      check(this.now() > job.actionBy, 'arbitration not over');
    } else {
      check(job.status === 'Held', 'not held');
      check(this.now() > job.deadline, 'deadline not passed');
    }
    return this.giveBack(ref, job);
  }

  async getJob(ref: Pick<EscrowRef, 'jobId' | 'consumerId'>): Promise<EscrowJob> {
    const job = this.jobs.get(keyOf(ref));
    return job
      ? { ...job }
      : { provider: '', amount: 0, deadline: 0, reviewWindow: 0, actionBy: 0, status: STATUS_NAMES[0], resultHash: '' };
  }

  private async release(ref: EscrowRef, job: EscrowJob): Promise<EscrowTxResult> {
    job.status = 'Released';
    await this.hedera.transferToken(this.escrowAddress, job.provider, job.amount);
    return this.emit('JobReleased', ref, job);
  }

  private async giveBack(ref: EscrowRef, job: EscrowJob): Promise<EscrowTxResult> {
    job.status = 'Refunded';
    await this.hedera.transferToken(this.escrowAddress, ref.consumerId, job.amount);
    return this.emit('JobRefunded', ref, job);
  }

  private mustJob(ref: EscrowRef): EscrowJob {
    const job = this.jobs.get(keyOf(ref));
    check(job !== undefined, 'not held');
    return job;
  }

  private emit(kind: EscrowEventKind, ref: EscrowRef, job: EscrowJob): EscrowTxResult {
    this.events.push({
      kind,
      contractJobRef: jobRef(ref.jobId),
      consumer: ref.consumerId,
      provider: job.provider,
      amount: job.amount,
      consensusTimestamp: new Date(this.now() * 1000).toISOString(),
    });
    this.txCount += 1;
    return { txId: `mem-${this.txCount}-${Date.now()}`, contractJobRef: jobRef(ref.jobId) };
  }
}

function keyOf(ref: Pick<EscrowRef, 'jobId' | 'consumerId'>): string {
  return `${ref.consumerId}/${jobRef(ref.jobId)}`;
}
