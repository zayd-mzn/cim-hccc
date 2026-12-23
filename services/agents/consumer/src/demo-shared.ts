/** What both demos do once the marketplace is wired: buy, then show the public record. */
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpServer, type MarketplaceEngine } from '@agent-market/mcp-server';
import type { ToolRecord } from '@agent-market/agent-kit';
import type { JobTrace, ReputationReport } from '@agent-market/reputation';
import { runConsumerAgent, type Purchase, type RunConsumerOptions } from './consumer.js';

/** Run the consumer agent over MCP and print every tool call. Returns what it bought. */
export async function buyOverMcp(
  engine: MarketplaceEngine,
  agentId: string,
  opts: Omit<RunConsumerOptions, 'mcp'>,
): Promise<Purchase> {
  const server = createMcpServer({ engine, agentId });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const mcp = new Client({ name: agentId, version: '0.2.0' });
  await mcp.connect(clientTransport);
  try {
    console.log('Consumer tool calls:');
    const run = await runConsumerAgent({
      ...opts,
      mcp,
      onToolCall: (t) => console.log(`  ${t.isError ? '✗' : '→'} ${t.name}: ${t.isError ? String(t.result) : summarize(t)}`),
    });
    console.log(`\nConsumer: ${run.finalAnswer}\n`);
    const purchase = run.purchases[0];
    if (!purchase) throw new Error('the agent bought nothing');
    return purchase;
  } finally {
    await mcp.close();
    await server.close();
  }
}

/** One readable line per tool result. */
function summarize({ name, result }: ToolRecord): string {
  const r = result as {
    providers: { name: string; reputation: { score: number | null } }[];
    jobId: string;
    status: string;
    paymentRequired: { amount: number };
    proof: { amount: number };
    data?: string;
    resultHash: string;
    sequenceNumber: number;
  };
  switch (name) {
    case 'discover_providers':
      return r.providers.map((p) => `${p.name} (reputation ${p.reputation.score ?? 'none yet'})`).join(', ') || 'nobody';
    case 'request_service':
      return `job ${r.jobId.slice(0, 8)}, price ${r.paymentRequired.amount} credits`;
    case 'pay_for_job':
      return `${r.proof.amount} credits locked in escrow`;
    case 'get_delivery':
      return r.data === undefined ? r.status : `${r.data.trimEnd().split('\n').length - 1} rows, sha256 ${r.resultHash.slice(0, 12)}…`;
    case 'confirm_delivery':
      return r.status;
    case 'log_decision':
      return `public message #${r.sequenceNumber}`;
    default:
      return JSON.stringify(result).slice(0, 220);
  }
}

/** Print a job as rebuilt from the audit log and escrow events, and the resulting scores. */
export function printRecord(report: ReputationReport, job: JobTrace): void {
  console.log('Rebuilt from the audit log (signatures verified) and the escrow events:');
  for (const step of Object.values(job.steps)) {
    console.log(`  #${step.sequenceNumber} [${step.message.type}] ${step.message.fromAgent} → ${step.message.toAgent}`);
  }
  console.log(`  escrow: ${job.escrow ?? 'nothing'} · outcome: ${job.outcome}\n`);
  for (const p of report.providers) {
    console.log(`Reputation of ${p.accountId}: ${p.score ?? 'unrated'} (${p.completed} completed, ${p.refunded + p.expired} failed, ${p.volume} credits earned)`);
  }
}
