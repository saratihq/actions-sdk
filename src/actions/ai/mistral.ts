import type { ApiKeyScheme } from '../../core/auth';
import {
  chatCompletionBody,
  chatCompletionEnding,
  chatCompletionText,
  makeGenerateText,
  usageField,
} from './generate-text';

/** Mistral authenticates with a bearer key in the `Authorization` header (OpenAI-shaped API). */
export const mistralAuth: ApiKeyScheme = {
  type: 'apiKey',
  origins: ['https://api.mistral.ai'],
  in: 'header',
  name: 'Authorization',
  prefix: 'Bearer ',
};

/** Per-request timeout of a Mistral model call: the 5 minutes Mistral's reasoning guide gives its client. */
export const mistralTimeoutMs = 300_000;

// Mistral Large 4 always reasons, and its thinking counts; 16,384 tokens fit in the 5 minutes a call has.
const REASONING_MAX_TOKENS = 16_384;
const MODEL_MAX_TOKENS: Readonly<Record<string, number>> = {
  'mistral-large-latest': REASONING_MAX_TOKENS,
  'mistral-small-latest': 1024,
};

/** `mistral.generate_text` — generate text with a Mistral chat model. */
export const mistralGenerateText = makeGenerateText({
  slug: 'mistral',
  name: 'Generate text (Mistral)',
  description: 'Generate text from a prompt using a Mistral chat model.',
  auth: mistralAuth,
  defaultModel: 'mistral-large-latest',
  models: Object.keys(MODEL_MAX_TOKENS),
  defaultMaxTokens: (model) => MODEL_MAX_TOKENS[model] ?? REASONING_MAX_TOKENS,
  timeoutMs: mistralTimeoutMs,
  buildUrl: () => 'https://api.mistral.ai/v1/chat/completions',
  buildBody: (input) => ({ ...chatCompletionBody(input), max_tokens: input.maxTokens }),
  extractText: chatCompletionText,
  ending: chatCompletionEnding,
  extractUsage: (data) => usageField(data, 'usage'),
});
