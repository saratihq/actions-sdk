import type { AuthScheme, DirectCredential } from './auth';
import { createDirectAuth } from './auth-factories';
import { ActionError, type ActionErrorCode } from './errors';
import { HttpClient } from './http/client';
import { guardedFetch } from './http/guarded-fetch';
import type { FetchLike, JsonValue } from './http/types';

/** What an app says of a key: `refused` also for one no request can carry, `limited` for one it knows that may not do the read, `unknown` when it didn't say. */
export type KeyVerdict = 'accepted' | 'limited' | 'refused' | 'unknown';

/** A read that needs as few rights as the app allows, to tell a good key from a wrong one. */
export interface KeyCheck {
  /** An address of the scheme's `origins`. */
  url: string;
  /** What it reads, to name the right a `limited` key lacks; unset where that is the account the key belongs to. */
  reads?: string;
  headers?: Record<string, string>;
  /** Makes the read a POST. */
  body?: JsonValue;
  /** The verdict where the status alone would give another one. */
  verdictOf?(status: number, data: unknown): KeyVerdict | undefined;
}

const TIME_LIMIT_MS = 10_000;

/** Failures of this side, which say nothing about the app or its key. */
const NOT_ASKED = new Set<ActionErrorCode>(['credential_scope', 'auth_missing', 'auth_unsupported']);

/** Asks the app once whether it takes a key, follows no redirect and changes nothing there; `null` where its scheme names no read for it. */
export async function checkKey(
  scheme: AuthScheme,
  credential: DirectCredential,
  options: { fetchImpl?: FetchLike; timeLimitMs?: number } = {},
): Promise<KeyVerdict | null> {
  const check = 'keyCheck' in scheme ? scheme.keyCheck : undefined;
  if (!check) return null;
  const { fetchImpl = guardedFetch, timeLimitMs = TIME_LIMIT_MS } = options;
  const http = new HttpClient({ retry: { retries: 0 } });
  // Where a redirect leads is asked nothing: its answer would not be about the key.
  const auth = createDirectAuth(scheme, credential, {
    fetchImpl: (url, init) => fetchImpl(url, { ...init, redirect: 'manual' }),
  });
  try {
    const { status, data } = await http.request(check.body === undefined ? 'GET' : 'POST', check.url, {
      auth,
      ...(check.headers ? { headers: check.headers } : {}),
      ...(check.body === undefined ? {} : { body: check.body }),
      timeLimitMs,
      throwOnError: false,
    });
    return check.verdictOf?.(status, data) ?? verdictFrom(status, data);
  } catch (err) {
    if (!(err instanceof ActionError) || NOT_ASKED.has(err.code)) throw err;
    // The address is ours, so what can't be sent is the key: masked by its app, or with a line break in it.
    return err.code === 'invalid_input' ? 'refused' : 'unknown';
  }
}

function verdictFrom(status: number, data: unknown): KeyVerdict {
  if (status === 401) return 'refused';
  if (status === 403) return 'limited';
  // Every one of these reads answers with JSON, so a page or an empty body is not the app's word.
  const answered = status >= 200 && status < 300 && typeof data === 'object' && data !== null;
  return answered ? 'accepted' : 'unknown';
}
