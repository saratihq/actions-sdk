import { gzipSync } from 'node:zlib';

import {
  type LoopbackServer,
  startLoopbackServer,
  withAllowedHosts,
  withEnv,
} from '../../testing/loopback-server';
import { fakeFetch, fakeResponse } from '../../testing/fakes';
import { createAuthHandle } from '../auth';
import { FILE_LIMIT_BYTES, STEP_OUTPUT_ENV } from '../limits';
import { HttpClient } from './client';
import { DirectTransport, type DirectTransportOptions } from './transport-direct';
import type { HttpMethod, NormalizedResponse } from './types';

/** A step may return 1,000 bytes here, so one response may hold 4,000. */
const setting = { [STEP_OUTPUT_ENV]: '1000' };

describe('the most one response may hold', () => {
  let server: LoopbackServer;
  let open = 0;

  beforeAll(async () => {
    server = await startLoopbackServer((req, res) => {
      const [, kind, size] = (req.url ?? '').split('/');
      if (kind === 'endless') {
        open += 1;
        const pour = setInterval(() => res.write('x'.repeat(1_000)), 1);
        res.on('close', () => {
          open -= 1;
          clearInterval(pour);
        });
      } else if (kind === 'gzip') {
        res.setHeader('content-encoding', 'gzip');
        res.end(gzipSync('x'.repeat(Number(size))));
      } else if (kind === 'json') {
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(Array.from({ length: Number(size) }, () => ({}))));
      } else {
        res.end(Buffer.alloc(Number(size), 'x'));
      }
    });
  });
  afterAll(() => server.close());

  const get = (
    path: string,
    {
      binary = false,
      method = 'GET',
      ...options
    }: { binary?: boolean; method?: HttpMethod } & Partial<DirectTransportOptions> = {},
  ): Promise<NormalizedResponse> =>
    withAllowedHosts('127.0.0.1', () =>
      new DirectTransport({ scheme: { type: 'none' }, credential: { type: 'none' }, ...options }).send({
        method,
        url: `http://127.0.0.1:${server.port}/${path}`,
        headers: {},
        ...(binary ? { responseType: 'binary' } : {}),
      }),
    );
  const refusal = (mb: string): object => ({
    ...tooLarge,
    message: `http://127.0.0.1:${server.port} answered with more than ${mb} MB, the most a step can read. Ask it for less, for example with a filter or smaller pages.`,
  });
  const tooLarge = { code: 'http_error', retryable: false, detail: { code: 'answer_too_large' } };

  it('is four times what a step may return, counted after decompression', async () => {
    await withEnv({ [STEP_OUTPUT_ENV]: '262144' }, async () => {
      expect((await get('plain/1048576')).data).toHaveLength(1_048_576);
      expect((await get('gzip/1048576')).data).toHaveLength(1_048_576);
      await expect(get('plain/1048577')).rejects.toMatchObject(refusal('1'));
      await expect(get('gzip/1048577')).rejects.toMatchObject(refusal('1'));
    });
  });

  it('stops reading there, and closes the connection', async () => {
    await withEnv(setting, async () => {
      await expect(get('endless')).rejects.toMatchObject({ code: 'http_error' });
      await new Promise((done) => setTimeout(done, 100));
      expect(open).toBe(0);
    });
  });

  it('is none where a step may return anything', async () => {
    await withEnv({ [STEP_OUTPUT_ENV]: '0' }, async () => {
      expect((await get('gzip/17825792')).data).toHaveLength(17 * 1024 * 1024);
    });
  });

  it('is the largest file for a file, whatever a step may return', async () => {
    await withEnv(setting, async () => {
      expect((await get(`plain/${FILE_LIMIT_BYTES}`, { binary: true })).data).toHaveLength(FILE_LIMIT_BYTES);
      await expect(get(`plain/${FILE_LIMIT_BYTES + 1}`, { binary: true })).rejects.toMatchObject({
        ...tooLarge,
        message: `http://127.0.0.1:${server.port} sent a file larger than 25 MB, the most a step can read.`,
      });
    });
  });

  it('holds for a fetch that only hands the body over whole', async () => {
    const fetchImpl = fakeFetch(() => fakeResponse(200, 'é'.repeat(2_001), {}));
    await withEnv(setting, async () => {
      await expect(get('', { fetchImpl })).rejects.toMatchObject(tooLarge);
    });
    expect((await get('', { fetchImpl })).data).toBe('é'.repeat(2_001));
    const file = fakeFetch(() => fakeResponse(200, Buffer.alloc(FILE_LIMIT_BYTES + 1), {}));
    await expect(get('', { fetchImpl: file, binary: true })).rejects.toMatchObject(tooLarge);
  });

  it('counts the lists and objects of a JSON answer, before it is parsed', async () => {
    await withEnv(setting, async () => {
      // 499 objects and the list around them are 500: half of what a step may return.
      expect((await get('json/499')).data).toHaveLength(499);
      await expect(get('json/500')).rejects.toMatchObject({
        ...tooLarge,
        message: `http://127.0.0.1:${server.port} answered with more than 500 lists and objects, the most a step can read. Ask it for less, for example with a filter or smaller pages.`,
      });
      const whole = fakeFetch(() =>
        fakeResponse(200, '[' + '[],'.repeat(500) + '1]', { 'content-type': 'application/json' }),
      );
      await expect(get('', { fetchImpl: whole })).rejects.toMatchObject(tooLarge);
      const text = fakeFetch(() => fakeResponse(200, '['.repeat(4_000), { 'content-type': 'text/plain' }));
      expect((await get('', { fetchImpl: text })).data).toHaveLength(4_000);
    });
    await withEnv({ [STEP_OUTPUT_ENV]: '0' }, async () => {
      expect((await get('json/2200000')).data).toHaveLength(2_200_000);
    });
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'says after a %s that a change may already be done',
    async (method) => {
      const done = ' If this step creates, changes or deletes something, that may already be done.';
      await withEnv(setting, async () => {
        for (const path of ['plain/4001', 'json/500'])
          await expect(get(path, { method })).rejects.toMatchObject({
            ...tooLarge,
            message: expect.stringMatching(new RegExp(`smaller pages\\.${done}$`)) as string,
          });
      });
      await expect(get(`plain/${FILE_LIMIT_BYTES + 1}`, { method, binary: true })).rejects.toMatchObject({
        ...tooLarge,
        message: expect.stringMatching(new RegExp(`can read\\.${done}$`)) as string,
      });
    },
  );

  it('sends a request whose answer is refused only once', async () => {
    const fetchImpl = fakeFetch(() => fakeResponse(200, 'x'.repeat(4_001), {}));
    const auth = createAuthHandle(
      'none',
      new DirectTransport({ scheme: { type: 'none' }, credential: { type: 'none' }, fetchImpl }),
    );
    await withEnv(setting, async () => {
      await expect(
        new HttpClient().post('https://api.test/orders', { auth, body: { n: 1 } }),
      ).rejects.toMatchObject(tooLarge);
    });
    expect(fetchImpl.calls).toHaveLength(1);
  });
});
