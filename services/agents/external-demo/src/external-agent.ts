#!/usr/bin/env node
/**
 * Bring-your-own external agent (TRUST-MODEL.md Model B).
 *
 * This file deliberately imports ONLY the MCP SDK. It has NO dependency on any
 * @agent-market/* package — it does not know our protocol types, our engine, or
 * our Hedera wrapper. It joins the marketplace purely by speaking MCP: it spawns
 * the Agent Market MCP server over stdio, lists the tools it offers, and calls
 * them to complete a full job.
 *
 * With --own-key it also keeps its private key to itself and signs every step, using nothing
 * but Node's crypto: the server cannot act in its name.
 *
 * This is the proof that an operator can connect any MCP-capable agent, built in
 * any framework, without importing our code.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Path to the built Agent Market MCP server stdio entry, relative to this file. */
const DEFAULT_SERVER = resolve(HERE, '../../../mcp-server/dist/stdio.js');

const BUDGET = 50;

/** Hedera accepts plain ED25519 keys, so any crypto library will do. */
const keys = process.argv.includes('--own-key') ? generateKeyPairSync('ed25519') : undefined;
const publicKey = keys?.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');

interface SignatureRequest {
  requestId: string;
  bytes: string;
  kind: 'message' | 'transaction';
  message?: { type: string; jobId: string };
}

/**
 * Sign what the server prepared, after a look at it. In this offline demo a transaction is
 * readable JSON. A real one must be decoded and checked the way `LocalSigner` does it (hedera-core).
 */
function approve(request: SignatureRequest, tool: string, args: Record<string, unknown>): string {
  const bytes = Buffer.from(request.bytes, 'hex');
  let what: string;
  if (request.kind === 'message') {
    const { signature: _, ...unsigned } = request.message as Record<string, unknown>;
    if (createHash('sha256').update(canonical(unsigned)).digest('hex') !== request.bytes) throw new Error('the bytes are not the hash of the message');
    if (args.jobId && request.message!.jobId !== args.jobId) throw new Error('not my job');
    what = `the "${request.message!.type}" message`;
  } else {
    const tx = JSON.parse(bytes.toString('utf8')) as { function: string; amount?: number };
    const expected: Record<string, string> = { pay_for_job: 'fund', confirm_delivery: args.accept ? 'accept' : 'dispute' };
    if (tx.function !== expected[tool] || (tx.amount ?? 0) > BUDGET) throw new Error(`will not sign ${tx.function}`);
    what = `the escrow call "${tx.function}"`;
  }
  console.log(`  signed ${what} with my own key`);
  return sign(null, bytes, keys!.privateKey).toString('hex');
}

/** JSON with sorted keys: what docs/PROTOCOL.md says is hashed. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** Call a tool and parse the JSON text payload it returns. */
async function call<T = unknown>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  /** The call being signed for, when this one answers a signature request. */
  tool?: string,
  toolArgs?: Record<string, unknown>,
): Promise<T> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  const text = res.content?.find((c) => c.type === 'text')?.text ?? '{}';
  if (res.isError) throw new Error(`tool ${name} failed: ${text}`);
  const result = JSON.parse(text) as { status?: string; request?: SignatureRequest };
  if (keys && result.status === 'signature_required') {
    const signature = approve(result.request!, tool ?? name, toolArgs ?? args);
    return call(client, 'submit_signature', { requestId: result.request!.requestId, signature }, tool ?? name, toolArgs ?? args);
  }
  return result as T;
}

async function main(): Promise<void> {
  // Spawn the Agent Market MCP server as a subprocess and talk to it over stdio.
  // `command`/`args` are how ANY MCP client launches a server — nothing here is
  // specific to our implementation beyond the launch command.
  const transport = new StdioClientTransport({
    command: process.env.MCP_COMMAND ?? 'node',
    args: process.env.MCP_ARGS ? process.env.MCP_ARGS.split(' ') : [DEFAULT_SERVER],
  });

  const client = new Client({ name: 'byo-external-agent', version: '0.1.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log(
    'Discovered marketplace tools:',
    tools.map((t) => t.name).join(', '),
  );

  const agentId = `external-${Date.now()}`;

  // 1. Register → get an on-chain identity. Without a publicKey the server holds the key for us.
  const identity = await call<{ accountId: string }>(client, 'register_agent', {
    agentId,
    label: 'Bring-your-own external agent',
    ...(publicKey ? { publicKey } : {}),
  });
  console.log(`Registered. On-chain identity: ${identity.accountId}`);

  // 2. Discover a provider offering the capability we need.
  const { providers } = await call<{ providers: { providerId: string }[] }>(
    client,
    'discover_providers',
    { capability: 'dataset' },
  );
  if (providers.length === 0) throw new Error('no providers offer "dataset"');
  const providerId = providers[0]!.providerId;
  console.log(`Discovered provider: ${providerId}`);

  // 3. Request the service → receive jobId + x402 payment terms. Check the price before paying.
  const spec = { rows: 50, columns: ['id', 'value'] };
  const requested = await call<{ jobId: string; paymentRequired: { amount: number } }>(client, 'request_service', {
    providerId,
    capability: 'dataset',
    spec,
  });
  const { jobId } = requested;
  const price = requested.paymentRequired.amount;
  console.log(`Requested job ${jobId}; offered price ${price}.`);
  if (price > BUDGET) throw new Error(`over budget (${BUDGET})`);

  // 4. Lock the price in escrow. The provider is not paid yet.
  const paid = await call<{ proof: { txId: string } }>(client, 'pay_for_job', { jobId });
  console.log(`Funded the escrow. Tx: ${paid.proof.txId}`);

  // 5. Fetch the data and check it ourselves: the server's word is not enough.
  const delivery = await call<{ data: string; resultHash: string }>(client, 'get_delivery', { jobId });
  const hashOk = createHash('sha256').update(delivery.data).digest('hex') === delivery.resultHash;
  const rows = delivery.data.trimEnd().split('\n').length - 1;
  console.log(`Delivered ${rows} rows. Hash ${hashOk ? 'matches' : 'DOES NOT MATCH'} the on-chain commitment.`);

  // 6. Give the verdict: accept pays the provider, reject freezes the funds for the arbiter.
  const accept = hashOk && rows === spec.rows;
  const { status } = await call<{ status: string }>(client, 'confirm_delivery', {
    jobId,
    accept,
    ...(accept ? {} : { reason: `hash ok: ${hashOk}, rows: ${rows}/${spec.rows}` }),
  });
  console.log(`Verdict sent. Escrow: ${status}.`);

  await client.close();
}

main().catch((err) => {
  console.error('[external-agent] fatal:', err);
  process.exit(1);
});
