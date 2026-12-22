import { ActionError } from '../../../core/errors';
import { type Ending, unfinished } from '../ending';
import { asRecord } from '../json';
import type {
  AgentConversationMessage,
  AgentModelRequest,
  AgentModelResult,
  AgentToolCall,
  AgentToolChoice,
  AgentUsage,
} from './types';

/** Cross-provider serialization helpers shared by the four adapters. */

/** Raised when a provider response lacks the expected message/candidate. */
export function throwNoTurn(label: string): never {
  throw new ActionError({
    code: 'provider_error',
    message: `${label}: response did not contain a model turn`,
    retryable: false,
  });
}

/** Whether the turn answers tool results: a model may end it with nothing to add to them. */
export function answersToolResults(req: AgentModelRequest | undefined): boolean {
  return req?.messages.at(-1)?.role === 'tool';
}

/**
 * The turn when it ended as a whole answer; one cut off or refused fails, so none of its calls runs. An empty one
 * fails too unless `mayBeEmpty`, for a failed step is run again, and the tools with it.
 */
export function completedTurn(
  label: string,
  ending: Ending,
  turn: AgentModelResult,
  mayBeEmpty: boolean,
): AgentModelResult {
  const wrote = turn.toolCalls.length > 0 || Boolean(turn.text?.trim());
  if (ending.kind === 'finished' && (wrote || mayBeEmpty)) return turn;
  throw unfinished(label, ending, { wrote, canRaise: false });
}

/** The request's tool choice when it binds tools; with none bound there is nothing to choose. */
export function boundToolChoice(req: AgentModelRequest): AgentToolChoice | undefined {
  return req.tools.length > 0 ? req.toolChoice : undefined;
}

/** Per buffer message, the call a tool result answers and its index: the k-th result for an id answers the latest turn's k-th call holding it. */
export function answeredCalls(
  messages: readonly AgentConversationMessage[],
): ({ call: AgentToolCall; index: number } | undefined)[] {
  let turn: readonly AgentToolCall[] = [];
  let answered = new Set<number>();
  return messages.map((message) => {
    if (message.role === 'assistant') {
      turn = message.toolCalls ?? [];
      answered = new Set();
    }
    if (message.role !== 'tool') return undefined;
    const holds = (call: AgentToolCall): boolean => call.id === message.toolCallId;
    const open = turn.findIndex((call, at) => holds(call) && !answered.has(at));
    const index = open === -1 ? turn.findIndex(holds) : open;
    const call = turn[index];
    if (!call) return undefined;
    answered.add(index);
    return { call, index };
  });
}

/** One parsed call before de-duplication: `id` may repeat within its response; `issued` is the id the provider sent. */
export interface ToolCallDraft {
  id: string;
  issued: string | undefined;
  name: string;
  input: unknown;
}

/** Make one response's call ids unique: the first holder keeps its id; a later one appends `_<index>` until free, noting `providerId`. */
export function uniqueToolCalls(drafts: readonly ToolCallDraft[]): AgentToolCall[] {
  const reserved = new Set(drafts.map((draft) => draft.id));
  const held = new Set<string>();
  return drafts.map(({ id, issued, name, input }, index) => {
    if (!held.has(id)) {
      held.add(id);
      return { id, name, input };
    }
    let unique = `${id}_${index}`;
    while (reserved.has(unique)) unique = `${unique}_${index}`;
    return { id: unique, name, input, providerId: issued ?? null };
  });
}

/** Parse a provider's JSON-string tool arguments to a value; fall back to the raw string. */
export function parseToolArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    // Keep the raw text rather than lose the call; the tool's schema validation surfaces it.
    return raw;
  }
}

/** Read a numeric token count off an (unknown) usage block; undefined when absent. */
function tokenCount(usage: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = usage?.[key];
  return typeof value === 'number' ? value : undefined;
}

/** Normalize a provider usage block to {@link AgentUsage}; `totalTokens` falls back to input+output. */
export function normalizeUsage(
  data: unknown,
  block: string,
  inputKey: string,
  outputKey: string,
  totalKey: string,
): AgentUsage | undefined {
  const usage = asRecord(asRecord(data)?.[block]);
  if (!usage) return undefined;
  const inputTokens = tokenCount(usage, inputKey);
  const outputTokens = tokenCount(usage, outputKey);
  const explicitTotal = tokenCount(usage, totalKey);
  const totalTokens =
    explicitTotal ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);
  const out: AgentUsage = {};
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (totalTokens !== undefined) out.totalTokens = totalTokens;
  return Object.keys(out).length > 0 ? out : undefined;
}
