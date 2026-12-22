import { ActionError } from './errors';

/** The operator's cap on one step's output, in bytes and 0 for none; this package's own maximums follow it. */
export const STEP_OUTPUT_ENV = 'STEP_OUTPUT_MAX_BYTES';

const MB = 1024 * 1024;
const DEFAULT_STEP_OUTPUT = 4 * MB;
const UNCAPPED_ANSWER = 16 * MB;

/** The largest file a step reads or makes. */
export const FILE_LIMIT_BYTES = 25 * MB;

function stepOutput(): number {
  const raw = process.env[STEP_OUTPUT_ENV]?.trim();
  const bytes = raw ? Number(raw) : DEFAULT_STEP_OUTPUT;
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : DEFAULT_STEP_OUTPUT;
}

/** The most text or JSON a step may work out: what it may return, or 16 MB where that has no cap. */
export const answerLimitBytes = (): number => stepOutput() || UNCAPPED_ANSWER;

/** The most text or JSON one response may hold: four times what a step may return, without a cap where that has none. */
export const responseLimitBytes = (): number => 4 * stepOutput() || Infinity;

/** A number of bytes as a message names it, such as "16 MB". */
export const inMb = (bytes: number): string => `${Number((bytes / MB).toFixed(2))} MB`;

/** An input a step refuses. */
export const refused = (message: string, cause?: unknown): ActionError =>
  new ActionError({ code: 'invalid_input', message, retryable: false, cause });

export const tooLarge = (what: string, limit: number): ActionError =>
  refused(`This ${what} gives more than ${inMb(limit)}. Make it return less, or give it less data.`);

/** Refuses an answer known to take at least `bytes` before it is built; `what` is the person's input as the message names it. */
export function assertFits(what: string, bytes: number): void {
  if (bytes > answerLimitBytes()) throw tooLarge(what, answerLimitBytes());
}
