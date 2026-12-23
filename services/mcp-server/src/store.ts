/**
 * Persistence for agents and jobs. Losing a paid job would strand its funds until the
 * refund deadline, so on testnet this must outlive the process (FileMarketStore).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentMessage } from '@agent-market/protocol';
import type { PaymentProof, PaymentRequired } from './payment.js';

/** Fixed pricing of a provider that joined over MCP. */
export interface ServiceListing {
  name: string;
  capabilities: string[];
  basePrice: number;
  /** Extra credits per `spec.rows`, rounded up in total. */
  pricePerRow?: number;
  /** Seconds the provider allows itself between offer and delivery. */
  deliverySecs?: number;
}

export interface AgentRecord {
  agentId: string;
  label?: string;
  accountId: string;
  publicKey: string;
  /** The agent holds the private key of `publicKey`; it signs through a SignatureDesk. */
  selfCustody?: boolean;
  /** sha256 of the secret that proves ownership. Absent: a platform agent, not claimable over MCP. */
  secretHash?: string;
  listing?: ServiceListing;
}

export type JobStatus =
  /** Waiting for a seller that signs its own offers. */
  | 'requested'
  | 'offered'
  | 'paid'
  | 'delivered'
  | 'released'
  | 'disputed'
  | 'refunded';

export interface Delivery {
  data: string;
  mimeType: string;
  resultHash: string;
  resultLocation: string;
}

export interface Job {
  jobId: string;
  consumerAgentId: string;
  consumerAccountId: string;
  providerId: string;
  providerAccountId: string;
  capability: string;
  spec: Record<string, unknown>;
  status: JobStatus;
  terms: PaymentRequired;
  /** ISO; the offer must be paid before this. */
  offerExpiresAt: string;
  proof?: PaymentProof;
  /** Set once produced, before it is committed on-chain, so a retry delivers the same bytes. */
  delivery?: Delivery;
  /** Unix seconds: end of the consumer's review window. */
  reviewUntil?: number;
  /** HCS sequence number of each message already written. */
  logged: Partial<Record<AgentMessage['type'], number>>;
}

export interface MarketStore {
  agents(): AgentRecord[];
  jobs(): Job[];
  saveAgent(agent: AgentRecord): void;
  saveJob(job: Job): void;
}

export class MemoryMarketStore implements MarketStore {
  protected readonly agentMap = new Map<string, AgentRecord>();
  protected readonly jobMap = new Map<string, Job>();

  agents(): AgentRecord[] {
    return [...this.agentMap.values()];
  }
  jobs(): Job[] {
    return [...this.jobMap.values()];
  }
  saveAgent(agent: AgentRecord): void {
    this.agentMap.set(agent.agentId, agent);
  }
  saveJob(job: Job): void {
    this.jobMap.set(job.jobId, job);
  }
}

/**
 * One JSON file, replaced atomically on every change. Belongs to one process at a time: two
 * would overwrite each other's jobs, so a second one is refused.
 */
export class FileMarketStore extends MemoryMarketStore {
  constructor(private readonly path: string) {
    super();
    mkdirSync(dirname(path), { recursive: true });
    this.lock();
    if (existsSync(path)) {
      const data = JSON.parse(readFileSync(path, 'utf8')) as { agents: AgentRecord[]; jobs: Job[] };
      for (const a of data.agents) this.agentMap.set(a.agentId, a);
      for (const j of data.jobs) this.jobMap.set(j.jobId, j);
    }
  }
  override saveAgent(agent: AgentRecord): void {
    super.saveAgent(agent);
    this.flush();
  }
  override saveJob(job: Job): void {
    super.saveJob(job);
    this.flush();
  }
  /** Let another process (or a new store) use the file. Also happens when the process exits. */
  close(): void {
    process.off('exit', this.unlock);
    this.unlock();
  }
  private readonly unlock = (): void => {
    openHere.delete(this.path);
    rmSync(`${this.path}.lock`, { force: true });
  };

  private lock(): void {
    const file = `${this.path}.lock`;
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const owner = Number(readFileSync(file, 'utf8'));
      // Our own id in a file we did not write: a restarted container, where ids repeat.
      if (owner === process.pid ? openHere.has(this.path) : isRunning(owner)) throw new Error(`${this.path} is in use by process ${owner}; stop that server first`);
      writeFileSync(file, String(process.pid)); // left behind by a crash
    }
    openHere.add(this.path);
    process.once('exit', this.unlock);
  }

  private flush(): void {
    writeJsonAtomic(this.path, { agents: this.agents(), jobs: this.jobs() });
  }
}

/** Files locked by this very process. */
const openHere = new Set<string>();

function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // only asks
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Write to a temp file and rename, so a crash never leaves a half-written file. Owner-only. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}
