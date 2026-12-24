/**
 * Streamable HTTP host: many agents, one marketplace. Each MCP session gets its own
 * McpServer (its identity); all sessions share the engine.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { MAX_DELIVERY_BYTES, type MarketplaceEngine } from './engine.js';
import { createMcpServer } from './server.js';

export interface HttpHostOptions {
  engine: MarketplaceEngine;
  registrationGrant?: number;
  /** Require `Authorization: Bearer <token>`. Needed to listen beyond localhost. */
  authToken?: string;
  /** Accepted Host header names. Default: localhost only (blocks DNS rebinding). */
  allowedHosts?: string[];
  maxSessions?: number;
  /** Requests one session may make per minute. Default 300. */
  maxPerMinute?: number;
  /** Close sessions idle for this long. Default 30 minutes. */
  idleMs?: number;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  lastSeen: number;
  /** Start and size of the current one-minute window. */
  windowStart: number;
  requests: number;
}

/** JSON escaping can double a payload; leave room for the envelope. */
const MAX_BODY_BYTES = MAX_DELIVERY_BYTES * 2 + 16_384;

export function createHttpHost(opts: HttpHostOptions): Server {
  const sessions = new Map<string, Session>();
  const hosts = new Set(opts.allowedHosts ?? ['localhost', '127.0.0.1', '[::1]']);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (!hosts.has(host)) return fail(res, 403, 'host not allowed');
    // Agents are not browsers. A browser page always sends Origin on these requests.
    const origin = req.headers.origin;
    if (origin && !(URL.canParse(origin) && hosts.has(new URL(origin).hostname))) return fail(res, 403, 'origin not allowed');
    const path = (req.url ?? '').split('?')[0];
    if (path === '/health') return send(res, 200, { ok: true });
    if (path !== '/mcp') return fail(res, 404, 'not found');
    if (opts.authToken && !sameToken(req.headers.authorization, `Bearer ${opts.authToken}`)) return fail(res, 401, 'unauthorized');

    const id = req.headers['mcp-session-id'];
    const existing = typeof id === 'string' ? sessions.get(id) : undefined;
    if (existing) {
      const now = Date.now();
      existing.lastSeen = now;
      if (now - existing.windowStart > 60_000) Object.assign(existing, { windowStart: now, requests: 0 });
      existing.requests += 1;
      if (existing.requests > (opts.maxPerMinute ?? 300)) return fail(res, 429, 'too many requests; slow down');
      return existing.transport.handleRequest(req, res, req.method === 'POST' ? await readJson(req) : undefined);
    }
    if (id !== undefined) return fail(res, 404, 'unknown session');
    if (req.method !== 'POST') return fail(res, 400, 'no session');

    const body = await readJson(req);
    if (!isInitializeRequest(body)) return fail(res, 400, 'expected an initialize request');
    if (sessions.size >= (opts.maxSessions ?? 100)) return fail(res, 503, 'too many sessions');

    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sid) => void sessions.set(sid, { transport, lastSeen: Date.now(), windowStart: Date.now(), requests: 0 }),
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await createMcpServer(opts).connect(transport as Parameters<ReturnType<typeof createMcpServer>['connect']>[0]);
    return transport.handleRequest(req, res, body);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof BadRequest) return fail(res, err.status, err.message);
      console.error('[mcp-http]', err);
      if (!res.headersSent) fail(res, 500, 'internal error');
      else res.end();
    });
  });

  const idleMs = opts.idleMs ?? 30 * 60_000;
  const sweep = setInterval(() => {
    for (const s of sessions.values()) if (Date.now() - s.lastSeen > idleMs) void s.transport.close();
  }, Math.min(idleMs, 60_000));
  sweep.unref();
  server.on('close', () => {
    clearInterval(sweep);
    for (const s of sessions.values()) void s.transport.close();
  });
  return server;
}

class BadRequest extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BadRequest(413, 'request too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest(400, 'invalid JSON');
  }
}

function sameToken(given: string | undefined, expected: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(given ?? ''), digest(expected));
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, message: string): void {
  send(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}
