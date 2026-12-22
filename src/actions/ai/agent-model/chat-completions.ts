import type { JsonValue } from '../../../core/http/types';
import { chatCompletionEnding, chatContentText, firstChoice } from '../generate-text';
import { asArray, asRecord } from '../json';
import { openaiSettings } from '../openai';
import {
  answeredCalls,
  answersToolResults,
  boundToolChoice,
  completedTurn,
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

/** The OpenAI / Mistral `/chat/completions` tool-calling shape; only Mistral's content can be a list of chunks. */

type ChatProvider = 'openai' | 'mistral';

/** Serialize the buffer to chat-completions messages (system prepended). */
function chatMessages(provider: ChatProvider, req: AgentModelRequest): JsonValue {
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
      out.push(assistantMessage(provider, message));
    }
  }
  return out;
}

/** An assistant turn → prose (or null) plus any `tool_calls` with JSON-string arguments. */
function assistantMessage(provider: ChatProvider, message: AgentConversationMessage): JsonValue {
  const toolCalls = message.toolCalls ?? [];
  const text = message.content ? message.content : null;
  return {
    role: 'assistant',
    // `content` must be present; null when the turn was purely tool calls.
    content: message.replay?.provider === provider ? message.replay.content : text,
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

function settings(
  provider: ChatProvider,
  { model, maxTokens }: AgentModelRequest,
): Record<string, JsonValue> {
  if (provider === 'openai') return openaiSettings(model, maxTokens);
  return maxTokens === undefined ? {} : { max_tokens: maxTokens };
}

function buildBody(provider: ChatProvider, req: AgentModelRequest): JsonValue {
  const toolChoice = boundToolChoice(req);
  return {
    model: req.model,
    messages: chatMessages(provider, req),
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
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...settings(provider, req),
  };
}

function parseResponse(provider: ChatProvider, data: unknown, req?: AgentModelRequest): AgentModelResult {
  const choice = firstChoice(data);
  const message = asRecord(choice?.message);
  if (!message) throwNoTurn(provider);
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
  const text = chatContentText(message.content);
  const usage = normalizeUsage(data, 'usage', 'prompt_tokens', 'completion_tokens', 'total_tokens');
  const thought = asArray(message.content)?.some((chunk) => asRecord(chunk)?.type === 'thinking') ?? false;
  const replay = thought ? { provider, content: message.content as JsonValue } : undefined;
  const turn: AgentModelResult = {
    ...(text ? { text } : {}),
    toolCalls,
    ...(usage ? { usage } : {}),
    ...(replay ? { replay } : {}),
  };
  const mayBeEmpty = choice?.finish_reason === 'stop' && answersToolResults(req);
  return completedTurn(provider, chatCompletionEnding(data), turn, mayBeEmpty);
}

/** Build one provider's chat-completions adapter. */
function chatCompletionsAdapter(provider: ChatProvider, url: string): AgentModelAdapter {
  return {
    buildUrl: () => url,
    buildBody: (req) => buildBody(provider, req),
    parseResponse: (data, req) => parseResponse(provider, data, req),
  };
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
