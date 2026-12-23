import type { AuthHandle } from '../../core/auth';
import { ActionError, isRetryableStatus } from '../../core/errors';
import type { HttpClient } from '../../core/http/client';
import type { JsonValue } from '../../core/http/types';
import { vendorCode } from './ending';
import { asArray, asRecord } from './json';
import { modelNotFound } from './retired-models';

export interface ModelCall {
  provider: string;
  model: string;
  url: string;
  auth: AuthHandle;
  headers?: Record<string, string>;
  body: JsonValue;
  timeoutMs?: number;
}

// Gemini names a bad key only in `details[].reason`; its `code` repeats the status.
function errorCodes(status: number, data: unknown): string[] {
  const root = asRecord(asArray(data)?.[0] ?? data);
  const error = asRecord(root?.error) ?? root;
  const reasons = (asArray(error?.details) ?? []).map((detail) => asRecord(detail)?.reason);
  const codes = [error?.type, error?.code, error?.status, ...reasons].map(vendorCode);
  return [...new Set(codes)].filter((code) => code !== undefined && code !== String(status)) as string[];
}

// Mistral answers an unknown model with a 400 and code 1500, the others with a 404.
function saysNoSuchModel(provider: string, status: number, codes: readonly string[]): boolean {
  return (
    status === 404 || codes.includes('model_not_found') || (provider === 'mistral' && codes.includes('1500'))
  );
}

/** POST one model call; a failure carries the status and the vendor's error codes, never its message. */
export async function postModel(http: HttpClient, call: ModelCall): Promise<unknown> {
  const { status, data } = await http.post<unknown>(call.url, {
    auth: call.auth,
    ...(call.headers ? { headers: call.headers } : {}),
    body: call.body,
    timeoutMs: call.timeoutMs,
    throwOnError: false,
  });
  if (status >= 200 && status < 300) return data;
  const codes = errorCodes(status, data);
  if (saysNoSuchModel(call.provider, status, codes)) throw modelNotFound(call.provider, call.model, status);
  throw new ActionError({
    code: 'http_error',
    message: `${call.provider}: HTTP ${status}${codes.length > 0 ? ` (${codes.join(', ')})` : ''}`,
    status,
    retryable: isRetryableStatus(status),
    detail: { status, codes },
  });
}
