/**
 * Agent tool-calling loop: ask the LLM for the next step, run the tool it picks on the MCP
 * server, feed the result back, repeat until it gives a final answer.
 *
 * The LLM reads text written by other agents, so it must be assumed to be manipulable.
 * Rules that protect money belong in `beforeTool`, not in the prompt.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { LlmClient, LlmMessage, LlmToolSpec } from './llm.js';

/** The part of an MCP client an agent needs. */
export type AgentMcpClient = Pick<Client, 'listTools' | 'callTool'>;

type Args = Record<string, unknown>;

export interface ToolRecord {
  name: string;
  arguments: Args;
  /** Parsed result, or the error text when `isError`. */
  result: unknown;
  isError: boolean;
}

export interface AgentRunResult {
  finalAnswer: string;
  /** Every tool call, failed ones included. */
  toolResults: ToolRecord[];
  transcript: LlmMessage[];
}

export interface AgentLoopOptions {
  llm: LlmClient;
  mcp: AgentMcpClient;
  systemPrompt: string;
  goal: string;
  /** Hard cap on LLM turns. Default 16. */
  maxSteps?: number;
  /** Give up after this many tool errors in a row. Default 3. */
  maxConsecutiveErrors?: number;
  /** Per-tool-call timeout (ms). On-chain calls are slow. Default 60s (the SDK's). */
  callTimeoutMs?: number;
  /** Longest tool result shown to the LLM, in characters. Default 20000. */
  maxResultChars?: number;
  /** Return a reason to refuse a call before it is made. */
  beforeTool?: (name: string, args: Args) => string | undefined;
  /** Observe a successful result; what it returns is what the LLM sees. */
  afterTool?: (name: string, args: Args, result: unknown) => unknown;
  /** Called after every tool call, failed or not, e.g. to show progress. */
  onToolCall?: (record: ToolRecord) => void;
}

async function loadTools(mcp: AgentMcpClient): Promise<LlmToolSpec[]> {
  const { tools } = await mcp.listTools();
  return tools.map((t) => ({ name: t.name, description: t.description ?? '', parameters: t.inputSchema }));
}

export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentRunResult> {
  const tools = await loadTools(opts.mcp);
  const maxSteps = opts.maxSteps ?? 16;
  const maxErrors = opts.maxConsecutiveErrors ?? 3;
  const maxChars = opts.maxResultChars ?? 20_000;

  const messages: LlmMessage[] = [
    { role: 'system', content: opts.systemPrompt },
    { role: 'user', content: opts.goal },
  ];
  const toolResults: ToolRecord[] = [];
  let errorsInARow = 0;

  for (let step = 0; step < maxSteps; step += 1) {
    const { toolCall, content = '' } = await opts.llm.next({ messages, tools });
    if (!toolCall) {
      messages.push({ role: 'assistant', content });
      return { finalAnswer: content, toolResults, transcript: messages };
    }

    const { name, arguments: args, invalid, providerData } = toolCall;
    messages.push({ role: 'assistant', content: '', toolCall: { name, arguments: args, ...(providerData === undefined ? {} : { providerData }) } });

    const refusal = invalid ?? opts.beforeTool?.(name, args);
    const outcome = refusal ? { isError: true, result: refusal } : await callTool(opts, name, args);
    const record = { name, arguments: args, ...outcome };
    toolResults.push(record);
    opts.onToolCall?.(record);

    // The LLM gets to correct itself, a few times.
    errorsInARow = outcome.isError ? errorsInARow + 1 : 0;
    if (errorsInARow >= maxErrors) throw new Error(`${maxErrors} tool errors in a row; last: ${name}: ${String(outcome.result)}`);

    const shown = outcome.isError ? { error: outcome.result } : (opts.afterTool?.(name, args, outcome.result) ?? outcome.result);
    const text = JSON.stringify(shown);
    messages.push({
      role: 'tool',
      toolName: name,
      content: text.length > maxChars ? `${text.slice(0, maxChars)}… [truncated, ${text.length} characters]` : text,
    });
  }
  throw new Error(`agent loop exceeded ${maxSteps} steps without a final answer`);
}

async function callTool(opts: AgentLoopOptions, name: string, args: Args): Promise<{ isError: boolean; result: unknown }> {
  try {
    const raw = await opts.mcp.callTool(
      { name, arguments: args },
      undefined,
      opts.callTimeoutMs ? { timeout: opts.callTimeoutMs } : undefined,
    );
    const text = (raw.content as Array<{ type: string; text?: string }> | undefined)?.find((c) => c.type === 'text')?.text ?? '';
    return raw.isError ? { isError: true, result: text || 'unknown error' } : { isError: false, result: parseJson(text) };
  } catch (err) {
    return { isError: true, result: err instanceof Error ? err.message : String(err) }; // timeout, bad arguments
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
