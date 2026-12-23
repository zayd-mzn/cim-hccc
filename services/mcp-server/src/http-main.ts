#!/usr/bin/env node
/**
 * Run the shared marketplace over HTTP.
 *
 *   MARKET_PORT=8787  MARKET_HOST=127.0.0.1  MARKET_NETWORK=testnet
 *   MARKET_AUTH_TOKEN=…        required when MARKET_HOST is not local
 *   MARKET_ALLOWED_HOSTS=a,b   Host names clients use to reach it
 */
import { createDemoMarket } from './demo-market.js';
import { createHttpHost } from './http.js';

const host = process.env.MARKET_HOST ?? '127.0.0.1';
const port = Number(process.env.MARKET_PORT ?? 8787);
const authToken = process.env.MARKET_AUTH_TOKEN || undefined;
if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !authToken) {
  console.error('MARKET_AUTH_TOKEN is required to listen beyond localhost: agents here spend real credits.');
  process.exit(1);
}

const { engine, network } = await createDemoMarket();
const server = createHttpHost({ engine, authToken, allowedHosts: process.env.MARKET_ALLOWED_HOSTS?.split(',') });
server.listen(port, host, () => console.log(`Agent Market MCP on http://${host}:${port}/mcp · settling ${network}`));

const settle = setInterval(() => void engine.settleDue(), 30_000);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    clearInterval(settle);
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
