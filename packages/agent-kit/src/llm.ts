/**
 * Provider-agnostic LLM interface for the agent tool-calling loop. Implement LlmClient to
 * plug in any model; OpenAiLlmClient covers OpenAI-compatible APIs and MockLlmClient runs
 * a fixed plan without an API key.
 */

export interface LlmToolSpec {
  name: string;
  description: string;
  /** JSON-schema-ish parameter description (kept loose; providers vary). */
  parameters: Record<string, unknown>;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Present on assistant turns that call a tool. */
  toolCall?: { name: string; arguments: Record<string, unknown>; providerData?: unknown };
  /** Present on tool-result turns. */
  toolName?: string;
}

export interface LlmResponse {
  /** Either a tool call to execute, or a final textual answer. */
  toolCall?: {
    name: string;
    arguments: Record<string, unknown>;
    /** Set when the model produced unusable arguments; the loop tells it so. */
    invalid?: string;
    /** Opaque data the provider wants back with this call, e.g. Gemini's thought signature. */
    providerData?: unknown;
  };
  content?: string;
}

export interface LlmClient {
  /** Given the conversation + available tools, decide the next step. */
  next(input: { messages: LlmMessage[]; tools: LlmToolSpec[] }): Promise<LlmResponse>;
}
