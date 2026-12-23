/**
 * @agent-market/protocol — the shared message schema + HCS audit format.
 *
 * EVERY component (both agents, the MCP server, the dashboard, the reputation
 * engine) imports from here. Never redefine these types locally.
 *
 * Any field change is a breaking change: bump PROTOCOL_VERSION and announce it.
 */
export * from './messages.js';
export * from './canonical.js';
export * from './hcs.js';
export * from './handshake.js';
export * from './refs.js';
export * from './signature.js';
