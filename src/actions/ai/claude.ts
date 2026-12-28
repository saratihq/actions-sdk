import type { ApiKeyScheme } from '../../core/auth';
import type { JsonValue } from '../../core/http/types';
import { type Ending, endingOf, type StopReasons } from './ending';
import { type GenerateInput, makeGenerateText, usageField } from './generate-text';
import { asArray, asRecord } from './json';

/** Anthropic authenticates with the raw key in `x-api-key` (no bearer prefix). */
export const claudeAuth: ApiKeyScheme = {
  type: 'apiKey',
  origins: ['https://api.anthropic.com'],
  in: 'header',
  name: 'x-api-key',
};

/** Per-request timeout of a Claude model call: the 10 minutes Anthropic's SDKs give a non-streaming request. */
export const claudeTimeoutMs = 600_000;

// Above 21,333 Anthropic's SDKs require streaming; the models at 1024 are the ones that do not think by default.
export const NON_STREAMING_CAP = 21_333;
const MODEL_MAX_TOKENS: Readonly<Record<string, number>> = {
  'claude-fable-5-2': NON_STREAMING_CAP,
  'claude-opus-5-6': NON_STREAMING_CAP,
  'claude-sonnet-5-6': NON_STREAMING_CAP,
  'claude-haiku-5-5': NON_STREAMING_CAP,
  'claude-opus-4-8': 1024,
  'claude-sonnet-5': NON_STREAMING_CAP,
  'claude-haiku-4-5-20251001': 1024,
};

/** Anthropic has no `response_format`, so JSON output is requested via the system prompt. */
function claudeSystem(input: GenerateInput): string | undefined {
  if (input.jsonOutput) return `${input.system ?? ''}\n\nRespond with only valid JSON.`;
  return input.system;
}

/** The Messages API body. `max_tokens` is REQUIRED by this API, so it is always sent. */
function claudeBody(input: GenerateInput): JsonValue {
  const system = claudeSystem(input);
  return {
    model: input.model,
    max_tokens: input.maxTokens,
    ...(system !== undefined ? { system } : {}),
    messages: [{ role: 'user', content: input.prompt }],
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
  };
}

/** Extract the first `text` block from the `content` array. */
function extractClaudeText(data: unknown): string | undefined {
  const block = asArray(asRecord(data)?.content)?.find((b) => asRecord(b)?.type === 'text');
  const text = asRecord(block)?.text;
  return typeof text === 'string' ? text : undefined;
}

const CLAUDE_STOPS: StopReasons = new Map([
  ['end_turn', 'finished'],
  ['stop_sequence', 'finished'],
  ['tool_use', 'finished'],
  ['max_tokens', 'max_tokens'],
  ['model_context_window_exceeded', 'context_window'],
  ['refusal', 'refused'],
]);

/** How a Messages API response ended; a refusal names its policy category when Claude gives one. */
export function claudeEnding(data: unknown): Ending {
  const response = asRecord(data);
  return endingOf(response?.stop_reason, CLAUDE_STOPS, asRecord(response?.stop_details)?.category ?? null);
}

/** `claude.generate_text` — generate text with an Anthropic Claude model. */
export const claudeGenerateText = makeGenerateText({
  slug: 'claude',
  name: 'Generate text (Claude)',
  description: 'Generate text from a prompt using an Anthropic Claude model.',
  auth: claudeAuth,
  defaultModel: 'claude-opus-4-8',
  models: Object.keys(MODEL_MAX_TOKENS),
  defaultMaxTokens: (model) => MODEL_MAX_TOKENS[model] ?? NON_STREAMING_CAP,
  temperatureDescription:
    'Sampling temperature, 0 to 1, for claude-haiku-4-5-20251001 only; leave blank for the others, which refuse any value but 1.',
  extraHeaders: { 'anthropic-version': '2023-06-01' },
  timeoutMs: claudeTimeoutMs,
  buildUrl: () => 'https://api.anthropic.com/v1/messages',
  buildBody: claudeBody,
  extractText: extractClaudeText,
  ending: claudeEnding,
  extractUsage: (data) => usageField(data, 'usage'),
});
