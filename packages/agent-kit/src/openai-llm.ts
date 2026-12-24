/**
 * OpenAI-compatible LlmClient.
 *
 * Talks to any OpenAI-style `/chat/completions` endpoint with tool calling:
 * OpenAI, Gemini, Groq, OpenRouter, Together, a local Ollama/llama.cpp server, or
 * Anthropic via its OpenAI-compatibility endpoint. Provider choice is just a
 * baseUrl + model + apiKey — no provider SDK dependency (uses fetch).
 *
 * This is the real LlmClient for the live demo. It implements the exact same
 * interface the MockLlmClient does, so the agent loop is unchanged.
 */
import type { LlmClient, LlmMessage, LlmResponse, LlmToolSpec } from './llm.js';

export interface OpenAiLlmClientOptions {
  /** API key. Falls back to OPENAI_API_KEY. */
  apiKey?: string;
  /** Chat-completions base URL. Default https://api.openai.com/v1. */
  baseUrl?: string;
  /** Model id. Default gpt-4o-mini. */
  model?: string;
  /** Sampling temperature. Default 0 (deterministic tool use). */
  temperature?: number;
  /** Timeout for one attempt, including reading the body (ms). Default 60s. */
  timeoutMs?: number;
  /** Extra attempts on network errors, 429 and 5xx. Default 3. */
  retries?: number;
  /** First backoff delay (ms), doubled each time. Default 1000. */
  retryDelayMs?: number;
  /** Optional fetch impl (for testing). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** OpenAI chat message shapes (the subset we emit/consume). */
interface OaiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Gemini 3 puts a thought signature here and rejects the next request without it. */
  extra_content?: unknown;
}
interface OaiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OaiToolCall[];
  tool_call_id?: string;
}

export class OpenAiLlmClient implements LlmClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly temperature: number;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAiLlmClientOptions = {}) {
    const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OpenAiLlmClient requires an apiKey (or OPENAI_API_KEY env var)');
    }
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(
      /\/$/,
      '',
    );
    this.model = options.model ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
    this.temperature = options.temperature ?? 0;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.retries = options.retries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async next(input: { messages: LlmMessage[]; tools: LlmToolSpec[] }): Promise<LlmResponse> {
    const body = {
      model: this.model,
      temperature: this.temperature,
      messages: toOaiMessages(input.messages),
      // The API rejects an empty tools array.
      ...(input.tools.length ? { tools: input.tools.map(toOaiTool), tool_choice: 'auto' as const } : {}),
    };

    const json = (await this.post('/chat/completions', body)) as {
      choices?: Array<{ message?: OaiMessage }>;
    };
    const message = json.choices?.[0]?.message;
    if (!message) throw new Error('LLM response had no message');

    const toolCall = message.tool_calls?.[0];
    if (toolCall) {
      const { name, arguments: raw } = toolCall.function;
      const extra = toolCall.extra_content === undefined ? {} : { providerData: toolCall.extra_content };
      try {
        const args: unknown = raw ? JSON.parse(raw) : {};
        if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
          return { toolCall: { name, arguments: args as Record<string, unknown>, ...extra } };
        }
      } catch {
        // reported below
      }
      return { toolCall: { name, arguments: {}, invalid: `arguments must be a JSON object, got: ${raw.slice(0, 200)}`, ...extra } };
    }

    return { content: message.content ?? '' };
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      let error: Error;
      let waitMs = this.retryDelayMs * 2 ** attempt;
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.ok) return await res.json();
        const text = await res.text().catch(() => '');
        error = new Error(`LLM request failed: ${res.status} ${res.statusText} ${text.slice(0, 500)}`);
        if (res.status !== 429 && res.status < 500) throw new Fatal(error);
        // Gemini says how long to wait in the message instead of the header.
        const retryAfter = Number(res.headers.get('retry-after') ?? /retry in ([\d.]+)s/i.exec(text)?.[1]);
        if (retryAfter > 0) waitMs = Math.min(retryAfter * 1000 + 250, 65_000);
      } catch (err) {
        if (err instanceof Fatal) throw err.error;
        error = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt >= this.retries) throw error;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/** An error that another attempt will not fix. */
class Fatal {
  constructor(readonly error: Error) {}
}

/**
 * Translate our LlmMessage[] into OpenAI chat messages in one pass, assigning a
 * unique id to each assistant tool_call and pairing it with the tool result that
 * follows it (the loop always emits tool results in call order).
 */
function toOaiMessages(messages: LlmMessage[]): OaiMessage[] {
  const out: OaiMessage[] = [];
  const pendingIds: string[] = []; // tool_call ids awaiting a tool result
  let seq = 0;

  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCall) {
      const id = `call_${seq++}_${m.toolCall.name}`;
      pendingIds.push(id);
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: [
          {
            id,
            type: 'function',
            function: {
              name: m.toolCall.name,
              arguments: JSON.stringify(m.toolCall.arguments),
            },
            ...(m.toolCall.providerData === undefined ? {} : { extra_content: m.toolCall.providerData }),
          },
        ],
      });
    } else if (m.role === 'tool') {
      const id = pendingIds.shift() ?? `call_${seq++}_${m.toolName ?? 'tool'}`;
      out.push({ role: 'tool', content: m.content, tool_call_id: id });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

/** Translate our LlmToolSpec into an OpenAI function tool. */
function toOaiTool(t: LlmToolSpec): {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
} {
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      // The MCP inputSchema is already JSON Schema — pass it straight through.
      parameters:
        t.parameters && Object.keys(t.parameters).length > 0
          ? t.parameters
          : { type: 'object', properties: {} },
    },
  };
}
