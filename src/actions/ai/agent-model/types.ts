import type { JsonValue } from '../../../core/http/types';

/** The tool-aware model-call contract: conversation buffer in, normalized turn + usage out. */

/** The provider families the agent's model call supports. */
export type AgentProvider = 'openai' | 'claude' | 'gemini' | 'mistral';

/** A permissive JSON-schema shape — one bound tool's `parameters`. */
export type JsonSchema = Record<string, unknown>;

/** A tool invocation the model requested — normalized across providers. */
export interface AgentToolCall {
  /** Call id threading the result back next turn, unique within its turn; synthesized when the provider sent none. */
  id: string;
  /** The tool name the model chose — resolved against the agent's bound tools. */
  name: string;
  /** The arguments the model produced (already JSON-parsed; never a raw string). */
  input: unknown;
  /** The id the provider issued, present only where `id` alone does not say it; null when it issued none. */
  providerId?: string | null;
}

/** One bound tool as the model call receives it (name + description + JSON-schema params). */
export interface AgentToolSchema {
  name: string;
  description: string;
  parameters: JsonSchema;
}

/** A provider's assistant turn exactly as it returned it, kept only to write that turn back on the wire. */
export interface AgentTurnReplay {
  /** The provider whose serializer writes `content` back; every other provider ignores it. */
  provider: AgentProvider;
  /** Gemini: the candidate's `parts`; Claude: the response's `content` blocks; Mistral: the message's `content` chunks. */
  content: JsonValue;
}

/** `auto` lets the model decide whether to call a tool; `none` forbids every call. */
export type AgentToolChoice = 'auto' | 'none';

/** One buffer message; `system` is not a buffer message — it rides the request's own `system` field. */
export interface AgentConversationMessage {
  role: 'user' | 'assistant' | 'tool';
  /** Free-form text: the user prompt, the model's prose, or a tool result rendered for the model. */
  content: string;
  /** Present on an `assistant` turn that requested tools — the calls it made (echoed back for context). */
  toolCalls?: AgentToolCall[];
  /** Present on a `tool` turn — which {@link AgentToolCall.id} this result answers. */
  toolCallId?: string;
  /** Set on an `assistant` turn that carried reasoning state; only its own provider writes it back, verbatim. */
  replay?: AgentTurnReplay;
}

/** Aggregate token usage, normalized across providers' differing field names. */
export interface AgentUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** One normalized model turn; an empty `toolCalls` is the final answer. */
export interface AgentModelResult {
  /** Absent when the turn wrote none: it called tools, or it is a Claude turn that ended on tool results with nothing to add. */
  text?: string;
  toolCalls: AgentToolCall[];
  usage?: AgentUsage;
  /** Present only when the raw turn carries reasoning state (thought signatures, thinking blocks). */
  replay?: AgentTurnReplay;
}

/** What the loop hands the model call each round (system + running buffer + the bound tools' schemas). */
export interface AgentModelRequest {
  provider: AgentProvider;
  model: string;
  /** The system prompt; empty string when none — omitted from the wire body. */
  system: string;
  messages: AgentConversationMessage[];
  tools: AgentToolSchema[];
  /** Whether the model may call `tools`; `none` keeps them in the request and forbids a call. Sent only when `tools` is non-empty. */
  toolChoice?: AgentToolChoice;
  temperature?: number;
  /** Upper bound on generated tokens; Anthropic requires it and defaults to 21,333. */
  maxTokens?: number;
}

/** One provider's wire adapter: build URL + body, parse into {@link AgentModelResult}; auth-free by design. */
export interface AgentModelAdapter {
  buildUrl(req: AgentModelRequest): string;
  /** Non-secret headers this provider requires (e.g. `anthropic-version`). */
  extraHeaders?: Record<string, string>;
  buildBody(req: AgentModelRequest): JsonValue;
  /** `req` is the request answered; without it, a Claude turn that ended empty after tool results fails. */
  parseResponse(data: unknown, req?: AgentModelRequest): AgentModelResult;
}
