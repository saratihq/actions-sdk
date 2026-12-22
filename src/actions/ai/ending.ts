import { ActionError } from '../../core/errors';

/** How a model's response ended, read from its vendor's own stop reason. */
export type Ending =
  | { kind: 'finished' }
  | { kind: 'max_tokens' | 'context_window' | 'call_limit' }
  | { kind: 'refused' | 'stopped'; reason?: string }
  | { kind: 'interrupted'; error: ActionError };

type EndingKind = Exclude<Ending['kind'], 'interrupted'>;

/** One vendor's stop reasons; any it does not list counts as stopped early. */
export type StopReasons = ReadonlyMap<string, EndingKind>;

const FINISHED: Ending = { kind: 'finished' };

/** A vendor's machine code, such as `overloaded_error`; undefined for prose, which can quote the prompt. */
export function vendorCode(value: unknown): string | undefined {
  const text = typeof value === 'number' ? String(value) : value;
  return typeof text === 'string' && /^[\w.-]{1,64}$/.test(text) ? text : undefined;
}

/** The ending a stop reason stands for; `detail` replaces it as the code a refusal shows. */
export function endingOf(reason: unknown, reasons: StopReasons, detail: unknown = reason): Ending {
  if (reason === undefined || reason === null) return FINISHED;
  const kind = (typeof reason === 'string' && reasons.get(reason)) || 'stopped';
  if (kind !== 'refused' && kind !== 'stopped') return { kind };
  const code = vendorCode(kind === 'refused' ? detail : reason);
  return { kind, ...(code === undefined ? {} : { reason: code }) };
}

interface Unfinished {
  /** Whether the response carried any of the answer. */
  wrote: boolean;
  /** Whether the person can raise Max tokens where the message is read. */
  canRaise: boolean;
}

function maxTokensMessage({ wrote, canRaise }: Unfinished): string {
  if (canRaise) {
    return wrote
      ? 'the answer was cut off at Max tokens; raise it, or ask for less in one answer'
      : 'thinking used the whole Max tokens budget before any text was written; thinking counts toward Max tokens, so raise it';
  }
  return wrote
    ? "the answer was cut off at the model's token limit; ask for less in one answer"
    : "thinking used the model's whole token limit before any text was written; ask for less in one answer";
}

/** Why a response is not a whole answer, for the person who reads the run. */
export function unfinishedMessage(ending: Ending, found: Unfinished): string {
  switch (ending.kind) {
    case 'max_tokens':
      return maxTokensMessage(found);
    case 'context_window':
      return "the conversation filled the model's context window before the answer was complete; send less, or pick a model with a larger one";
    case 'call_limit':
      return 'the answer is longer than one call to this model can return; ask for less in one answer';
    case 'refused':
      return `the model refused to answer${ending.reason ? ` (${ending.reason})` : ''}`;
    case 'stopped':
      return `the model stopped before its answer was complete${ending.reason ? ` (${ending.reason})` : ''}`;
    case 'interrupted':
      return `only part of the answer arrived. ${ending.error.message}`;
    case 'finished':
      return 'the model ended its turn with no text and no tool call';
  }
}

/** The failure for a response that is not a whole answer. */
export function unfinished(label: string, ending: Ending, found: Unfinished): ActionError {
  if (ending.kind === 'interrupted') return ending.error;
  return new ActionError({
    code: 'provider_error',
    message: `${label}: ${unfinishedMessage(ending, found)}`,
    retryable: false,
  });
}
