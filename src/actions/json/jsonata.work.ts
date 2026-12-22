import jsonata from 'jsonata';

import type { JsonValue } from '../../core/http/types';

export async function evaluate({
  query,
  data,
}: {
  query: string;
  data: JsonValue;
}): Promise<{ result: JsonValue }> {
  try {
    return { result: ((await jsonata(query).evaluate(data)) ?? null) as JsonValue };
  } catch (err) {
    // jsonata throws plain objects as well as errors.
    throw new Error(`JSONata query failed: ${(err as { message?: string }).message ?? String(err)}`);
  }
}
