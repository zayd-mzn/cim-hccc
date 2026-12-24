/**
 * Wraps an MCP client for an agent that holds its own key. The marketplace answers some tool
 * calls with a request to sign something; this answers those by itself, so the agent (or its
 * LLM) just sees the final result. `sign` decides what may be signed: see LocalSigner in
 * hedera-core.
 */
import type { AgentMcpClient } from './loop.js';

const SUBMIT = 'submit_signature';

export interface SignFn<Request> {
  (request: Request, context: { tool: string; args: Record<string, unknown> }): Promise<string>;
}

export function withSigner<Request>(mcp: AgentMcpClient, sign: SignFn<Request>): AgentMcpClient {
  const client = {
    async listTools(...params: Parameters<AgentMcpClient['listTools']>) {
      const listed = await mcp.listTools(...params);
      return { ...listed, tools: listed.tools.filter((t) => t.name !== SUBMIT) };
    },
    async callTool(...[params, schema, options]: Parameters<AgentMcpClient['callTool']>) {
      const context = { tool: params.name, args: params.arguments ?? {} };
      let result = await mcp.callTool(params, schema, options);
      for (;;) {
        const request = signatureRequest<Request>(result);
        if (!request) return result;
        const signature = await sign(request, context); // throws if refused: the operation then expires
        result = await mcp.callTool({ name: SUBMIT, arguments: { requestId: request.requestId, signature } }, schema, options);
      }
    },
  };
  return client as AgentMcpClient;
}

function signatureRequest<Request>(result: unknown): (Request & { requestId: string }) | undefined {
  const { isError, content } = result as { isError?: boolean; content?: Array<{ text?: string }> };
  if (isError || !content?.[0]?.text?.startsWith('{"status":"signature_required"')) return undefined;
  return (JSON.parse(content[0].text) as { request: Request & { requestId: string } }).request;
}
