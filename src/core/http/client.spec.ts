import { createAuth } from '../auth-factories';
import { ActionError } from '../errors';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { HttpClient } from './client';
import type { NormalizedResponse, Transport } from './types';

const FAST_RETRY = { retries: 3, baseDelayMs: 1, maxDelayMs: 2, jitter: false };

function ok(data: unknown, status = 200, headers: Record<string, string> = {}): NormalizedResponse {
  return { status, headers, data };
}

describe('HttpClient', () => {
  it('returns 2xx data and merges query params into the URL', async () => {
    const transport = new FakeTransport(() => ok({ hello: 'world' }));
    const client = new HttpClient();
    const res = await client.get<{ hello: string }>('https://api.test/x', {
      auth: stubAuth(transport),
      query: { a: 1, b: ['p', 'q'] },
    });
    expect(res.data).toEqual({ hello: 'world' });
    expect(transport.requests[0]?.url).toBe('https://api.test/x?a=1&b=p&b=q');
  });

  it('throws the normalized failure shape on a non-2xx', async () => {
    const transport = new FakeTransport(() => ok({ message: 'not found' }, 404));
    const client = new HttpClient({ retry: FAST_RETRY });
    await expect(client.get('https://api.test/x', { auth: stubAuth(transport) })).rejects.toMatchObject({
      status: 404,
      retryable: false,
    });
  });

  it('returns the response instead of throwing when throwOnError is false', async () => {
    const transport = new FakeTransport(() => ok({ err: 'bad' }, 400));
    const client = new HttpClient();
    const res = await client.get('https://api.test/x', { auth: stubAuth(transport), throwOnError: false });
    expect(res.status).toBe(400);
  });

  it('retries a retryable failure on an idempotent GET, then succeeds', async () => {
    const transport = new FakeTransport((_, i) => (i === 0 ? ok('boom', 503) : ok({ ok: true })));
    const client = new HttpClient({ retry: FAST_RETRY });
    const res = await client.get<{ ok: boolean }>('https://api.test/x', { auth: stubAuth(transport) });
    expect(res.data).toEqual({ ok: true });
    expect(transport.requests).toHaveLength(2);
  });

  it('does NOT retry a POST on a 500 (no double-side-effect)', async () => {
    const transport = new FakeTransport(() => ok('server error', 500));
    const client = new HttpClient({ retry: FAST_RETRY });
    await expect(
      client.post('https://api.test/x', { auth: stubAuth(transport), body: { a: 1 } }),
    ).rejects.toBeInstanceOf(ActionError);
    expect(transport.requests).toHaveLength(1);
  });

  it('DOES retry a POST when the transport never reached the server (status 0)', async () => {
    let calls = 0;
    const transport = new FakeTransport(() => {
      calls += 1;
      if (calls === 1) throw new ActionError({ code: 'transport_unreachable', message: 'down', status: 0 });
      return ok({ ok: true });
    });
    const client = new HttpClient({ retry: FAST_RETRY });
    const res = await client.post<{ ok: boolean }>('https://api.test/x', {
      auth: stubAuth(transport),
      body: { a: 1 },
    });
    expect(res.data).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it('retries an explicitly-idempotent POST', async () => {
    const transport = new FakeTransport((_, i) => (i === 0 ? ok('x', 503) : ok({ ok: true })));
    const client = new HttpClient({ retry: FAST_RETRY });
    const res = await client.post<{ ok: boolean }>('https://api.test/x', {
      auth: stubAuth(transport),
      body: { a: 1 },
      idempotent: true,
    });
    expect(res.data).toEqual({ ok: true });
    expect(transport.requests).toHaveLength(2);
  });

  it('gives up after the retry budget and throws', async () => {
    const transport = new FakeTransport(() => ok('always', 503));
    const client = new HttpClient({ retry: FAST_RETRY });
    await expect(client.get('https://api.test/x', { auth: stubAuth(transport) })).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
    expect(transport.requests).toHaveLength(4); // 1 + 3 retries
  });

  it('enforces the timeout even if the transport ignores the abort signal', async () => {
    const hanging = new FakeTransport(() => ok({}));
    // Override send to hang forever regardless of the signal.
    jest.spyOn(hanging, 'send').mockImplementation(() => new Promise<never>(() => undefined));
    const client = new HttpClient({ retry: { ...FAST_RETRY, retries: 0 } });
    await expect(
      client.get('https://api.test/x', { auth: stubAuth(hanging), timeoutMs: 20 }),
    ).rejects.toThrow(/timed out/);
  });
});

describe('HttpClient — why an app refused', () => {
  it.each([
    [
      { type: 'error', error: { type: 'x', message: 'Your credit balance is too low.' } },
      'HTTP 400: Your credit balance is too low.',
    ],
    [{ error: 'invalid_grant' }, 'HTTP 400: invalid_grant'],
    [{ error: { code: 7 }, detail: 'The date is in the past.' }, 'HTTP 400: The date is in the past.'],
    [{ message: '', error: { code: 7 }, error_description: 'No such grant.' }, 'HTTP 400: No such grant.'],
    [{ message: 'First.', error: { message: 'Second.' } }, 'HTTP 400: First.'],
    ['Plain words.', 'HTTP 400: Plain words.'],
    [null, 'HTTP 400'],
    [{ error: { code: 7 } }, 'HTTP 400'],
    [{ error: { message: { text: 'nested once more' } } }, 'HTTP 400'],
  ])('is read from its answer %j', async (data, message) => {
    const transport = new FakeTransport(() => ({ status: 400, headers: {}, data }));
    await expect(
      new HttpClient().get('https://api.example.com/x', { auth: stubAuth(transport) }),
    ).rejects.toMatchObject({ message });
  });
});

describe('HttpClient — an answer that is a web page', () => {
  it.each([
    '<!doctype html><html lang="en"><head><title>Not found</title></head></html>',
    '\r\n<html>\r\n<head><title>404 Not Found</title></head>',
    '<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">',
  ])('says that a web page came back, without quoting it: %s', async (page) => {
    const transport = new FakeTransport(() => ({ status: 404, headers: {}, data: page }));
    await expect(
      new HttpClient().get('https://api.example.com/x', { auth: stubAuth(transport) }),
    ).rejects.toMatchObject({
      status: 404,
      message: 'HTTP 404: the address answered with a web page, not with data',
    });
  });

  it('still quotes an error in plain text or XML', async () => {
    for (const data of ['no such list', '<Error><Code>NoSuchKey</Code></Error>']) {
      const transport = new FakeTransport(() => ({ status: 404, headers: {}, data }));
      await expect(
        new HttpClient().get('https://api.example.com/x', { auth: stubAuth(transport) }),
      ).rejects.toMatchObject({ message: `HTTP 404: ${data}` });
    }
  });
});

describe('HttpClient — a caller abort', () => {
  const aborted = (): AbortSignal => {
    const controller = new AbortController();
    controller.abort();
    return controller.signal;
  };

  it('is never handed to the transport when the signal is already aborted, even one that ignores signals', async () => {
    const sends: string[] = [];
    const deaf: Transport = {
      kind: 'deaf',
      send: (req) => {
        sends.push(req.url);
        return new Promise((resolve) =>
          setTimeout(() => resolve({ status: 200, headers: {}, data: null }), 20),
        );
      },
    };
    await expect(
      new HttpClient().post('https://api.test/charge', {
        auth: createAuth({ type: 'oauth2', origins: ['https://api.test'] }, deaf),
        body: { amount: 1 },
        signal: aborted(),
      }),
    ).rejects.toMatchObject({
      code: 'transport_timeout',
      message: 'request aborted by caller',
      retryable: false,
    });
    expect(sends).toEqual([]);
  });

  it.each([
    ['the backoff', {}],
    ['a Retry-After wait', { 'retry-after': '5' }],
  ])('during %s ends with the same ActionError as any other abort', async (_label, headers) => {
    const transport = new FakeTransport(() => ({ status: 503, headers, data: null }));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const failure = await new HttpClient({ retry: { retries: 3, baseDelayMs: 1_000, jitter: false } })
      .get('https://api.test/x', { auth: stubAuth(transport), signal: controller.signal })
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ActionError);
    expect(failure).toMatchObject({
      code: 'transport_timeout',
      message: 'request aborted by caller',
      retryable: false,
    });
    expect(transport.requests).toHaveLength(1);
  });
});

describe('HttpClient — a time limit on the whole call', () => {
  const silent = (): FakeTransport => {
    const transport = new FakeTransport(() => ok({}));
    const record = transport.send.bind(transport);
    jest.spyOn(transport, 'send').mockImplementation(async (req) => {
      await record(req);
      return new Promise<never>(() => undefined);
    });
    return transport;
  };
  const failureOf = (call: Promise<unknown>): Promise<unknown> => call.catch((err: unknown) => err);

  it.each(['GET', 'POST'] as const)(
    'ends a %s nobody answers at the limit, sent once and saying what the limit was',
    async (method) => {
      const transport = silent();
      const started = Date.now();
      const failure = await failureOf(
        new HttpClient({ retry: FAST_RETRY }).request(method, 'https://api.test/x', {
          auth: stubAuth(transport),
          timeLimitMs: 1_000,
        }),
      );
      expect(failure).toBeInstanceOf(ActionError);
      expect(failure).toMatchObject({
        code: 'transport_timeout',
        status: 0,
        retryable: true,
        message: 'time limit of 1 second reached',
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(990);
      expect(transport.requests).toHaveLength(1);
      expect(transport.requests[0]!.signal!.aborted).toBe(true);
    },
  );

  it('covers every try together, and names the last failure', async () => {
    const transport = silent();
    const failure = await failureOf(
      new HttpClient({ retry: { ...FAST_RETRY, retries: 1_000 } }).get('https://api.test/x', {
        auth: stubAuth(transport),
        timeoutMs: 50,
        timeLimitMs: 400,
      }),
    );
    expect(failure).toMatchObject({
      message: 'time limit of 0.4 seconds reached; the last failed try: request timed out after 50ms',
    });
    expect(transport.requests.length).toBeGreaterThan(1);
    expect(transport.requests.length).toBeLessThanOrEqual(8);
  });

  it.each([
    ['the backoff', {}],
    ['a Retry-After wait', { 'retry-after': '5' }],
  ])('covers %s between tries', async (_label, headers) => {
    const transport = new FakeTransport(() => ok({ message: 'busy' }, 503, headers));
    const started = Date.now();
    const failure = await failureOf(
      new HttpClient({ retry: { retries: 3, baseDelayMs: 5_000, jitter: false } }).get('https://api.test/x', {
        auth: stubAuth(transport),
        timeLimitMs: 100,
      }),
    );
    expect(failure).toMatchObject({
      code: 'transport_timeout',
      message: 'time limit of 0.1 seconds reached; the last failed try: HTTP 503: busy',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(transport.requests).toHaveLength(1);
  });

  it('never sends a POST again once it may have arrived, however much of the limit is left', async () => {
    const transport = silent();
    const failure = await failureOf(
      new HttpClient({ retry: FAST_RETRY }).post('https://api.test/charge', {
        auth: stubAuth(transport),
        body: { amount: 1 },
        timeoutMs: 20,
        timeLimitMs: 5_000,
      }),
    );
    expect(failure).toMatchObject({ message: 'request timed out after 20ms' });
    expect(transport.requests).toHaveLength(1);
  });

  it('leaves an answer inside the limit, and a failure no retry would help, as they are', async () => {
    const auth = (status: number) => stubAuth(new FakeTransport(() => ok({ message: 'm' }, status)));
    const client = new HttpClient({ retry: FAST_RETRY });
    await expect(
      client.get('https://api.test/x', { auth: auth(200), timeLimitMs: 5_000 }),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      client.get('https://api.test/x', { auth: auth(404), timeLimitMs: 5_000 }),
    ).rejects.toMatchObject({ code: 'http_error', status: 404, message: 'HTTP 404: m' });
  });

  it('still ends as a caller abort when the caller stops first', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(
      new HttpClient().get('https://api.test/x', {
        auth: stubAuth(silent()),
        signal: controller.signal,
        timeLimitMs: 5_000,
      }),
    ).rejects.toMatchObject({ message: 'request aborted by caller', retryable: false });
  });
});
