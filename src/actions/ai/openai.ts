import type { ApiKeyScheme } from '../../core/auth';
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

/** `openai.generate_text` — generate text with an OpenAI chat model. */
export const openaiGenerateText = makeGenerateText({
  slug: 'openai',
  name: 'Generate text (OpenAI)',
  description: 'Generate text from a prompt using an OpenAI chat model.',
  auth: openaiAuth,
  // Chat models only — o-series reasoning models 400 against the shared body (no `max_tokens`/`temperature`).
  defaultModel: 'gpt-4o',
  models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini'],
  timeoutMs: openaiTimeoutMs,
  buildUrl: () => 'https://api.openai.com/v1/chat/completions',
  buildBody: chatCompletionBody,
  extractText: chatCompletionText,
  ending: chatCompletionEnding,
  extractUsage: (data) => usageField(data, 'usage'),
});
