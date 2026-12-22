import type { ApiKeyScheme } from '../../core/auth';
import type { JsonValue } from '../../core/http/types';
import {
  chatCompletionBody,
  chatCompletionEnding,
  chatCompletionText,
  makeGenerateText,
  usageField,
} from './generate-text';

/** OpenAI authenticates with a bearer key in the `Authorization` header. */
export const openaiAuth: ApiKeyScheme = {
  type: 'apiKey',
  origins: ['https://api.openai.com'],
  in: 'header',
  name: 'Authorization',
  prefix: 'Bearer ',
};

/** Per-request timeout of an OpenAI model call: the 10 minutes OpenAI's own SDK waits. */
export const openaiTimeoutMs = 600_000;

const DEFAULT_MODEL = 'gpt-6-luna';

/** OpenAI's own part of a request. GPT-6 Luna takes tools here, and a temperature, only without reasoning. */
export function openaiSettings(model: string, maxTokens: number | undefined): Record<string, JsonValue> {
  return {
    ...(maxTokens !== undefined ? { max_completion_tokens: maxTokens } : {}),
    ...(model === DEFAULT_MODEL ? { reasoning_effort: 'none' } : {}),
  };
}

/** `openai.generate_text` — generate text with an OpenAI chat model. */
export const openaiGenerateText = makeGenerateText({
  slug: 'openai',
  name: 'Generate text (OpenAI)',
  description: 'Generate text from a prompt using an OpenAI chat model.',
  auth: openaiAuth,
  defaultModel: DEFAULT_MODEL,
  models: [DEFAULT_MODEL, 'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini'],
  timeoutMs: openaiTimeoutMs,
  buildUrl: () => 'https://api.openai.com/v1/chat/completions',
  buildBody: (input) => ({ ...chatCompletionBody(input), ...openaiSettings(input.model, input.maxTokens) }),
  extractText: chatCompletionText,
  ending: chatCompletionEnding,
  extractUsage: (data) => usageField(data, 'usage'),
});
