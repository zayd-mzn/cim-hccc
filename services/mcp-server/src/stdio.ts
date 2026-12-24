#!/usr/bin/env node
/**
 * stdio entry point: the client starts this process and is its only agent. To put several
 * agents in ONE marketplace, run the HTTP server instead (http-main.ts).
 *
 * stdout carries the protocol; log to stderr only.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createDemoMarket } from './demo-market.js';
import { createMcpServer } from './server.js';

const { engine, network } = await createDemoMarket();
await createMcpServer({ engine }).connect(new StdioServerTransport());
console.error(`[agent-market-mcp] stdio, settling ${network}`);
