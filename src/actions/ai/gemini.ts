import type { ApiKeyScheme } from '../../core/auth';
import { ActionError } from '../../core/errors';
import { backoffDelay, type RetryPolicy, sleep } from '../../core/http/retry';
import type { JsonValue } from '../../core/http/types';
import { type Ending, endingOf, type StopReasons, vendorCode } from './ending';
import { type GenerateInput, makeGenerateText, type ModelResponse, usageField } from './generate-text';
import { asArray, asRecord } from './json';

/** Gemini takes the key as a `?key=` query parameter. */
export const geminiAuth: ApiKeyScheme = {
  type: 'apiKey',
  origins: ['https://generativelanguage.googleapis.com'],
  in: 'query',
  name: 'key',
};

/** Per-request timeout of a Gemini model call, each long-decode hop its own: the 20 minutes Google advises. */
export const geminiTimeoutMs = 1_200_000;

type GeminiBody = { [key: string]: JsonValue };

// Google's long-decode guide: above 32,768 without a continuation token, a non-streaming REST call to Gemini 4 Carbon is a 400.
const REST_REQUEST_CAP = 32_768;

/** The `:generateContent` request body. `systemInstruction` and JSON mode live in their own slots. */
function geminiBody(input: GenerateInput): GeminiBody {
  return {
    contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
    ...(input.system !== undefined ? { systemInstruction: { parts: [{ text: input.system }] } } : {}),
    generationConfig: {
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      maxOutputTokens: input.maxTokens,
      ...(input.jsonOutput ? { responseMimeType: 'application/json' } : {}),
    },
  };
}

/** The first candidate of a `:generateContent` response. */
export function firstCandidate(data: unknown): Record<string, unknown> | undefined {
  return asRecord(asArray(asRecord(data)?.candidates)?.[0]);
}

// A MAX_TOKENS stop carries a token too, but resuming it needs a higher budget, so only CONTINUATION continues.
function continuationToken(hop: unknown): string | undefined {
  const candidate = firstCandidate(hop);
  if (candidate?.finishReason !== 'CONTINUATION') return undefined;
  const token = candidate.continuationToken;
  if (typeof token === 'string' && token !== '') return token;
  throw new ActionError({
    code: 'provider_error',
    message:
      'gemini: a CONTINUATION response carried no continuation token, so the rest of the answer cannot be fetched',
    retryable: false,
  });
}

// REST reports usage per hop.
function sumUsage(hops: unknown[]): Record<string, number> | undefined {
  const blocks = hops
    .map((hop) => asRecord(asRecord(hop)?.usageMetadata))
    .filter((block) => block !== undefined);
  if (blocks.length === 0) return undefined;
  const total: Record<string, number> = {};
  for (const [key, value] of blocks.flatMap((block) => Object.entries(block))) {
    if (typeof value === 'number') total[key] = (total[key] ?? 0) + value;
  }
  return total;
}

function joinHops(hops: unknown[]): unknown {
  if (hops.length === 1) return hops[0];
  const candidates = hops.map(firstCandidate);
  const last = candidates[candidates.length - 1];
  const parts = candidates.flatMap((candidate) => asArray(asRecord(candidate?.content)?.parts) ?? []);
  return {
    candidates: [{ ...last, content: { ...asRecord(last?.content), parts } }],
    usageMetadata: sumUsage(hops),
  };
}

// A hop that fails is not charged, so a vendor's passing failure is sent again before the answer is cut short.
const HOP_RETRY: RetryPolicy = { retries: 2, baseDelayMs: 2_000, maxDelayMs: 10_000, jitter: true };
const LONG_DECODE_LIMIT_MS = 3_600_000;

async function resendHop(send: () => Promise<unknown>): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (err) {
      const passing = err instanceof ActionError && err.code === 'http_error' && err.retryable;
      if (!passing || attempt === HOP_RETRY.retries) throw err;
      await sleep(backoffDelay(attempt, HOP_RETRY));
    }
  }
}

function longDecodeLimit(message: string): ActionError {
  return new ActionError({ code: 'provider_error', message: `gemini: ${message}`, retryable: false });
}

async function longDecode(
  post: (body: GeminiBody) => Promise<unknown>,
  body: GeminiBody,
  input: GenerateInput,
): Promise<ModelResponse> {
  const started = Date.now();
  const mostHops = Math.ceil(input.maxTokens / REST_REQUEST_CAP) + 1;
  const hops = [await post(body)];
  try {
    for (;;) {
      const token = continuationToken(hops[hops.length - 1]);
      if (token === undefined) return { data: joinHops(hops) };
      if (hops.length >= mostHops)
        throw longDecodeLimit(`the answer did not end within ${mostHops} requests`);
      if (Date.now() - started >= LONG_DECODE_LIMIT_MS) throw longDecodeLimit('the answer took over an hour');
      hops.push(await resendHop(() => post({ ...body, continuationToken: token })));
    }
  } catch (err) {
    if (!(err instanceof ActionError)) throw err;
    return { data: joinHops(hops), interrupted: err };
  }
}

/** Join the first candidate's non-thought text parts. */
function extractGeminiText(data: unknown): string | undefined {
  const texts = (asArray(asRecord(firstCandidate(data)?.content)?.parts) ?? [])
    .map(asRecord)
    .filter((part) => part?.thought !== true)
    .map((part) => part?.text)
    .filter((text) => typeof text === 'string');
  return texts.length > 0 ? texts.join('') : undefined;
}

const GEMINI_STOPS: StopReasons = new Map([
  ['STOP', 'finished'],
  ['MAX_TOKENS', 'max_tokens'],
  ['CONTINUATION', 'call_limit'],
  ['SAFETY', 'refused'],
  ['BLOCKLIST', 'refused'],
  ['PROHIBITED_CONTENT', 'refused'],
  ['SPII', 'refused'],
  ['ESCALATION', 'refused'],
]);

/** How a `:generateContent` response ended; a blocked prompt has no candidate, only its block reason. */
export function geminiEnding(data: unknown): Ending {
  const blocked = asRecord(asRecord(data)?.promptFeedback)?.blockReason;
  return blocked === undefined
    ? endingOf(firstCandidate(data)?.finishReason, GEMINI_STOPS)
    : { kind: 'refused', reason: vendorCode(blocked) };
}

/** `gemini.generate_text` — generate text with a Google Gemini model. */
export const geminiGenerateText = makeGenerateText({
  slug: 'gemini',
  name: 'Generate text (Google Gemini)',
  description: 'Generate text from a prompt using a Google Gemini model.',
  auth: geminiAuth,
  defaultModel: 'gemini-3.6-flash',
  models: ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-carbon'],
  defaultMaxTokens: () => REST_REQUEST_CAP,
  timeoutMs: geminiTimeoutMs,
  buildUrl: (input) =>
    `https://generativelanguage.googleapis.com/v1beta/models/${input.model}:generateContent`,
  buildBody: geminiBody,
  send: longDecode,
  extractText: extractGeminiText,
  ending: geminiEnding,
  extractUsage: (data) => usageField(data, 'usageMetadata'),
});
