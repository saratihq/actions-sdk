import type { JsonValue } from '../../../core/http/types';
import { asArray, asRecord } from '../generate-text';
import { openaiSettings } from '../openai';
import {
  answeredCalls,
  normalizeUsage,
  parseToolArguments,
  throwNoTurn,
  type ToolCallDraft,
  uniqueToolCalls,
} from './shared';
import type {
  AgentConversationMessage,
  AgentModelAdapter,
  AgentModelRequest,
  AgentModelResult,
} from './types';

/** The OpenAI / Mistral `/chat/completions` tool-calling shape — both APIs are identical here. */

/** Serialize the buffer to chat-completions messages (system prepended). */
function chatMessages(req: AgentModelRequest): JsonValue {
  const answered = answeredCalls(req.messages);
  const out: JsonValue[] = [];
  if (req.system) out.push({ role: 'system', content: req.system });
  for (const [at, message] of req.messages.entries()) {
    if (message.role === 'user') {
      out.push({ role: 'user', content: message.content });
    } else if (message.role === 'tool') {
      const id = message.toolCallId ?? '';
      out.push({
        role: 'tool',
        tool_call_id: id,
        // Mistral requires the function name on the result; OpenAI tolerates it.
        name: answered[at]?.call.name ?? id,
        content: message.content,
      });
    } else {
      out.push(assistantMessage(message));
    }
  }
  return out;
}

/** An assistant turn → prose (or null) plus any `tool_calls` with JSON-string arguments. */
function assistantMessage(message: AgentConversationMessage): JsonValue {
  const toolCalls = message.toolCalls ?? [];
  return {
    role: 'assistant',
    // `content` must be present; null when the turn was purely tool calls.
    content: message.content ? message.content : null,
    ...(toolCalls.length > 0
      ? {
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
          })),
        }
      : {}),
  };
}

type ChatProvider = 'openai' | 'mistral';

function settings(
  provider: ChatProvider,
  { model, maxTokens }: AgentModelRequest,
): Record<string, JsonValue> {
  if (provider === 'openai') return openaiSettings(model, maxTokens);
  return maxTokens === undefined ? {} : { max_tokens: maxTokens };
}

function buildBody(provider: ChatProvider, req: AgentModelRequest): JsonValue {
  return {
    model: req.model,
    messages: chatMessages(req),
    // Omit `tools` entirely when empty — OpenAI/Mistral 400 on an empty `tools` array.
    ...(req.tools.length > 0
      ? {
          tools: req.tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters as JsonValue,
            },
          })),
        }
      : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...settings(provider, req),
  };
}

function parseResponse(data: unknown): AgentModelResult {
  const message = asRecord(asRecord(asArray(asRecord(data)?.choices)?.[0])?.message);
  if (!message) throwNoTurn('openai-chat');
  const drafts: ToolCallDraft[] = [];
  for (const raw of asArray(message.tool_calls) ?? []) {
    const call = asRecord(raw);
    const fn = asRecord(call?.function);
    if (fn && typeof fn.name === 'string') {
      const issued = typeof call?.id === 'string' ? call.id : undefined;
      drafts.push({ id: issued ?? fn.name, issued, name: fn.name, input: parseToolArguments(fn.arguments) });
    }
  }
  const toolCalls = uniqueToolCalls(drafts);
  const text = typeof message.content === 'string' ? message.content : '';
  const usage = normalizeUsage(data, 'usage', 'prompt_tokens', 'completion_tokens', 'total_tokens');
  return { ...(text ? { text } : {}), toolCalls, ...(usage ? { usage } : {}) };
}

/** Build one provider's chat-completions adapter. */
function chatCompletionsAdapter(provider: ChatProvider, url: string): AgentModelAdapter {
  return { buildUrl: () => url, buildBody: (req) => buildBody(provider, req), parseResponse };
}

/** OpenAI Chat Completions tool-aware adapter. */
export const openaiAgentAdapter = chatCompletionsAdapter(
  'openai',
  'https://api.openai.com/v1/chat/completions',
);

/** Mistral Chat Completions tool-aware adapter (same wire shape as OpenAI). */
export const mistralAgentAdapter = chatCompletionsAdapter(
  'mistral',
  'https://api.mistral.ai/v1/chat/completions',
);
