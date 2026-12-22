import type { JsonValue } from '../../../core/http/types';
import { claudeEnding, NON_STREAMING_CAP } from '../claude';
import { asArray, asRecord } from '../json';
import {
  boundToolChoice,
  completedTurn,
  normalizeUsage,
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

/** Anthropic Messages API tool use: `tool_result` blocks must ride INSIDE a user turn. */

/** One assistant turn → its blocks as returned when it thought, else text (if any) + `tool_use` blocks. */
function assistantBlocks(message: AgentConversationMessage): JsonValue {
  if (message.replay?.provider === 'claude') return message.replay.content;
  const blocks: JsonValue[] = [];
  if (message.content) blocks.push({ type: 'text', text: message.content });
  for (const call of message.toolCalls ?? []) {
    blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input as JsonValue });
  }
  return blocks.length > 0 ? blocks : message.content;
}

/** Serialize the buffer to Anthropic messages, merging runs of tool results into one user turn. */
function anthropicMessages(messages: readonly AgentConversationMessage[]): JsonValue {
  const out: JsonValue[] = [];
  let pendingResults: JsonValue[] = [];
  const flush = (): void => {
    if (pendingResults.length > 0) {
      out.push({ role: 'user', content: pendingResults });
      pendingResults = [];
    }
  };
  for (const message of messages) {
    if (message.role === 'tool') {
      pendingResults.push({
        type: 'tool_result',
        tool_use_id: message.toolCallId ?? '',
        content: message.content,
      });
      continue;
    }
    flush();
    if (message.role === 'user') out.push({ role: 'user', content: message.content });
    else out.push({ role: 'assistant', content: assistantBlocks(message) });
  }
  flush();
  return out;
}

function buildBody(req: AgentModelRequest): JsonValue {
  const toolChoice = boundToolChoice(req);
  return {
    model: req.model,
    // Required by Anthropic; thinking counts toward it, so the default is the most a call may ask for.
    max_tokens: req.maxTokens ?? NON_STREAMING_CAP,
    ...(req.system ? { system: req.system } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    // Omit `tools` entirely when empty, matching the other adapters.
    ...(req.tools.length > 0
      ? {
          tools: req.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters as JsonValue,
          })),
        }
      : {}),
    ...(toolChoice ? { tool_choice: { type: toolChoice } } : {}),
    messages: anthropicMessages(req.messages),
  };
}

// Continuing a tool-use turn requires its thinking blocks back unmodified, in their original order.
const REASONING_BLOCKS = new Set(['thinking', 'redacted_thinking']);

function isReasoning(block: unknown): boolean {
  const type = asRecord(block)?.type;
  return typeof type === 'string' && REASONING_BLOCKS.has(type);
}

// Claude can end its turn on tool results with nothing to add to them.
function endedOnToolResults(data: unknown, req: AgentModelRequest | undefined): boolean {
  return asRecord(data)?.stop_reason === 'end_turn' && req?.messages.at(-1)?.role === 'tool';
}

function parseResponse(data: unknown, req?: AgentModelRequest): AgentModelResult {
  const content = asArray(asRecord(data)?.content);
  if (!content) throwNoTurn('claude');
  const textParts: string[] = [];
  const drafts: ToolCallDraft[] = [];
  for (const raw of content) {
    const block = asRecord(raw);
    if (block?.type === 'text' && typeof block.text === 'string') textParts.push(block.text);
    else if (block?.type === 'tool_use' && typeof block.name === 'string') {
      const issued = typeof block.id === 'string' ? block.id : undefined;
      drafts.push({ id: issued ?? block.name, issued, name: block.name, input: block.input ?? {} });
    }
  }
  const toolCalls = uniqueToolCalls(drafts);
  const text = textParts.join('');
  const usage = normalizeUsage(data, 'usage', 'input_tokens', 'output_tokens', 'total_tokens');
  const replay = content.some(isReasoning)
    ? { provider: 'claude' as const, content: content as JsonValue }
    : undefined;
  const turn: AgentModelResult = {
    ...(text ? { text } : {}),
    toolCalls,
    ...(usage ? { usage } : {}),
    ...(replay ? { replay } : {}),
  };
  return completedTurn('claude', claudeEnding(data), turn, endedOnToolResults(data, req));
}

/** The Anthropic tool-aware adapter. */
export const anthropicAgentAdapter: AgentModelAdapter = {
  buildUrl: () => 'https://api.anthropic.com/v1/messages',
  extraHeaders: { 'anthropic-version': '2023-06-01' },
  buildBody,
  parseResponse,
};
