import { ActionError, type ActionErrorCode } from './errors';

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

/** The most lists and objects one JSON answer may hold: as many as fit in what a step may return, at two characters each. */
export const responsePieceLimit = (): number => Math.ceil(stepOutput() / 2) || Infinity;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LIST = 0x5b;
const OBJECT = 0x7b;

/** Counts the lists and objects in a JSON text as its bytes arrive; each call tells whether there are more than `most` by now. */
export function jsonPieceCounter(most = responsePieceLimit()): (part: Uint8Array) => boolean {
  let pieces = 0;
  let quoted = false;
  let escaped = false;
  return (part) => {
    // Three times as fast as `for … of` here, over megabytes.
    for (let i = 0; i < part.length; i += 1) {
      const byte = part[i];
      if (escaped) escaped = false;
      else if (byte === QUOTE) quoted = !quoted;
      else if (quoted) escaped = byte === BACKSLASH;
      else if (byte === LIST || byte === OBJECT) pieces += 1;
    }
    return pieces > most;
  };
}

/** A number of bytes as a message names it, such as "16 MB". */
export const inMb = (bytes: number): string => `${Number((bytes / MB).toFixed(2))} MB`;

/** A number of lists and objects as a message names it. */
export const inPieces = (pieces: number): string => `${pieces.toLocaleString('en-US')} lists and objects`;

/** An answer refused for its size: asking again would bring the same one. */
export const answerTooLarge = (code: ActionErrorCode, message: string): ActionError =>
  new ActionError({ code, message, retryable: false, detail: { code: 'answer_too_large' } });

/** Whether `err` refuses an answer for its size. */
export const isAnswerTooLarge = (err: unknown): err is ActionError =>
  err instanceof ActionError && (err.detail as { code?: unknown } | undefined)?.code === 'answer_too_large';

/** An input a step refuses. */
export const refused = (message: string, cause?: unknown): ActionError =>
  new ActionError({ code: 'invalid_input', message, retryable: false, cause });

export const tooLarge = (what: string, limit: number): ActionError =>
  refused(`This ${what} gives more than ${inMb(limit)}. Make it return less, or give it less data.`);

/** Refuses JSON text with more lists and objects than one answer may hold, before it is read; `what` is the person's input. */
export function assertReadable(what: string, text: string): void {
  if (!jsonPieceCounter()(Buffer.from(text))) return;
  throw refused(
    `This ${what} holds more than ${inPieces(responsePieceLimit())}, the most a step can read. Give it less data.`,
  );
}

/** Refuses an answer known to take at least `bytes` before it is built; `what` is the person's input as the message names it. */
export function assertFits(what: string, bytes: number): void {
  if (bytes > answerLimitBytes()) throw tooLarge(what, answerLimitBytes());
}
