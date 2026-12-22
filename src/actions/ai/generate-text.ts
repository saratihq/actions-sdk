import type { ApiKeyScheme } from '../../core/auth';
import { defineAction } from '../../core/action';
import { ActionError } from '../../core/errors';
import type { JsonValue } from '../../core/http/types';
import { checkbox, dropdown, longText, number } from '../../core/props';
import { type Ending, endingOf, type StopReasons, unfinished, unfinishedMessage } from './ending';
import { asArray, asRecord } from './json';
import { postModel } from './model-call';
import { modelLabel, modelToRun, refuseRetiredModel, retiredModels } from './retired-models';

/** The "generate text" family: one prompt-in / text-out action per LLM provider, from a single factory. */

const DEFAULT_MAX_TOKENS = 1024;

/** The uniform output every provider returns. */
export interface GenerateTextOutput {
  text: string;
  model: string;
  usage?: unknown;
  /** Set when `text` is only part of the answer: why it ends early. */
  incomplete?: string;
}

/** What a provider's {@link ProviderConfig.send} got back. */
export interface ModelResponse {
  data: unknown;
  /** The failure that kept the rest of a long answer from arriving. */
  interrupted?: ActionError;
}

/** The typed, defaulted request the factory hands each provider's body/url builder. */
export interface GenerateInput {
  prompt: string;
  system?: string;
  model: string;
  temperature?: number;
  /** Always resolved (defaults to the provider's {@link ProviderConfig.defaultMaxTokens} for the model, else 1024). */
  maxTokens: number;
  /** Always resolved (defaults to false). */
  jsonOutput: boolean;
}

/** What a single provider contributes on top of the shared shape. */
export interface ProviderConfig<TBody extends JsonValue = JsonValue> {
  /** Catalog slug — also the brand icon key. One of: openai | claude | gemini | mistral. */
  slug: string;
  name: string;
  description: string;
  auth: ApiKeyScheme;
  /** Pre-selected model (the dropdown's default). */
  defaultModel: string;
  /** Static model options offered by this provider. */
  models: readonly string[];
  /** `Max tokens` for a model when the step leaves it blank; set, the field has no pre-fill, else it pre-fills 1024. */
  defaultMaxTokens?: (model: string) => number;
  /** What the Temperature field says when only some of this provider's models take one. */
  temperatureDescription?: string;
  /** Non-secret headers this provider requires on every call (e.g. anthropic-version). */
  extraHeaders?: Record<string, string>;
  /** Per-request timeout of the model call; unset, the HTTP client's default. */
  timeoutMs?: number;
  /** The POST URL — some providers (Gemini) put the model in the path. */
  buildUrl(input: GenerateInput): string;
  /** The provider-shaped JSON request body. */
  buildBody(input: GenerateInput): TBody;
  /** Make the call through `post` and return the response to read; defaults to one POST of the body. */
  send?: (
    post: (body: TBody) => Promise<unknown>,
    body: TBody,
    input: GenerateInput,
  ) => Promise<ModelResponse>;
  /** Pull the generated text out of the (unknown) response; undefined when it carries none. */
  extractText(data: unknown): string | undefined;
  /** How the response ended; unset, every response counts as finished. */
  ending?(data: unknown): Ending;
  /** Pull the provider's usage/metadata block, if any. */
  extractUsage(data: unknown): unknown;
}

/** Build one provider's `<slug>.generate_text` action; every provider has the same props, only some defaults differ. */
export function makeGenerateText<TBody extends JsonValue>(config: ProviderConfig<TBody>) {
  const defaultMaxTokens = config.defaultMaxTokens ?? (() => DEFAULT_MAX_TOKENS);
  const maxTokensField = config.defaultMaxTokens
    ? { description: "Upper bound on tokens to generate; leave blank for the model's default." }
    : { description: 'Upper bound on tokens to generate.', defaultValue: DEFAULT_MAX_TOKENS };
  return defineAction({
    type: `${config.slug}.generate_text`,
    name: config.name,
    description: config.description,
    auth: config.auth,
    props: {
      prompt: longText({ label: 'Prompt', description: 'The user prompt to generate from.', required: true }),
      system: longText({
        label: 'System prompt',
        description: 'Optional instructions that steer the model.',
        required: false,
      }),
      model: dropdown<string, true>({
        label: 'Model',
        description: 'Which model to call.',
        required: true,
        defaultValue: config.defaultModel,
        options: config.models.map((model) => ({ label: modelLabel(model), value: model })),
        retired: retiredModels(config.slug),
      }),
      temperature: number({
        label: 'Temperature',
        description: config.temperatureDescription ?? 'Sampling temperature; higher is more random.',
        required: false,
      }),
      maxTokens: number({ label: 'Max tokens', required: false, ...maxTokensField }),
      jsonOutput: checkbox({
        label: 'JSON output',
        description: 'Ask the model to return valid JSON.',
        required: false,
        defaultValue: false,
      }),
    },
    async run({ auth, props, http }): Promise<GenerateTextOutput> {
      refuseRetiredModel(config.slug, props.model);
      const model = modelToRun(props.model);
      const input: GenerateInput = {
        prompt: props.prompt,
        ...(props.system !== undefined ? { system: props.system } : {}),
        model,
        ...(props.temperature !== undefined ? { temperature: props.temperature } : {}),
        maxTokens: props.maxTokens ?? defaultMaxTokens(model),
        jsonOutput: props.jsonOutput ?? false,
      };
      const url = config.buildUrl(input);
      const post = (body: TBody): Promise<unknown> =>
        postModel(http, {
          provider: config.slug,
          model: input.model,
          url,
          auth,
          headers: config.extraHeaders,
          body,
          timeoutMs: config.timeoutMs,
        });
      const body = config.buildBody(input);
      const { data, interrupted }: ModelResponse = config.send
        ? await config.send(post, body, input)
        : { data: await post(body) };
      const ending: Ending = interrupted
        ? { kind: 'interrupted', error: interrupted }
        : (config.ending?.(data) ?? { kind: 'finished' });
      const text = answerText(config.slug, config.extractText(data), ending);
      const usage = config.extractUsage(data);
      return {
        text,
        model: input.model,
        ...(usage !== undefined ? { usage } : {}),
        ...(ending.kind === 'finished' ? {} : { incomplete: unfinishedMessage(ending, FOUND_TEXT) }),
      };
    },
  });
}

// ─── response-boundary helpers ───

const FOUND_TEXT = { wrote: true, canRaise: true };

/** The text a step returns, whole or cut off; a refusal, or an ending with no text at all, fails. */
function answerText(label: string, text: string | undefined, ending: Ending): string {
  if (ending.kind === 'refused' || (!text && ending.kind !== 'finished')) {
    throw unfinished(label, ending, { wrote: Boolean(text), canRaise: true });
  }
  if (text !== undefined) return text;
  throw new ActionError({
    code: 'provider_error',
    message: `${label}: response did not contain generated text`,
    retryable: false,
  });
}

/** Read a top-level field off the (unknown) response. */
export function usageField(data: unknown, key: string): unknown {
  return asRecord(data)?.[key];
}

// ─── OpenAI-shaped chat completions (OpenAI + Mistral) ───

/** What a `/chat/completions` request says the same way to OpenAI and Mistral; each adds its own token limit. */
export function chatCompletionBody(input: GenerateInput): Record<string, JsonValue> {
  return {
    model: input.model,
    messages: [
      ...(input.system !== undefined ? [{ role: 'system', content: input.system }] : []),
      { role: 'user', content: input.prompt },
    ],
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.jsonOutput ? { response_format: { type: 'json_object' } } : {}),
  };
}

const CHAT_COMPLETION_STOPS: StopReasons = new Map([
  ['stop', 'finished'],
  ['tool_calls', 'finished'],
  ['function_call', 'finished'],
  ['length', 'max_tokens'],
  ['model_length', 'context_window'],
  ['content_filter', 'refused'],
]);

/** The first choice of an OpenAI-shaped response. */
export function firstChoice(data: unknown): Record<string, unknown> | undefined {
  return asRecord(asArray(asRecord(data)?.choices)?.[0]);
}

/** How an OpenAI-shaped response ended; OpenAI also puts a refusal in a field of its own. */
export function chatCompletionEnding(data: unknown): Ending {
  const choice = firstChoice(data);
  return asRecord(choice?.message)?.refusal
    ? { kind: 'refused' }
    : endingOf(choice?.finish_reason, CHAT_COMPLETION_STOPS);
}

/** A message's text: the string itself, or the text chunks a Mistral model that reasons puts beside its thinking. */
export function chatContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  const texts = (asArray(content) ?? [])
    .map(asRecord)
    .filter((chunk) => chunk?.type === 'text')
    .map((chunk) => chunk?.text)
    .filter((text) => typeof text === 'string');
  return texts.length > 0 ? texts.join('') : undefined;
}

/** The text of `choices[0].message` in an OpenAI-shaped response. */
export function chatCompletionText(data: unknown): string | undefined {
  return chatContentText(asRecord(firstChoice(data)?.message)?.content);
}
