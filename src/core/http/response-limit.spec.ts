import { gzipSync } from 'node:zlib';

import {
  type LoopbackServer,
  startLoopbackServer,
  withAllowedHosts,
  withEnv,
} from '../../testing/loopback-server';
import { fakeFetch, fakeResponse } from '../../testing/fakes';
import { FILE_LIMIT_BYTES, STEP_OUTPUT_ENV } from '../limits';
import { DirectTransport, type DirectTransportOptions } from './transport-direct';
import type { NormalizedResponse } from './types';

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
      } else {
        res.end(Buffer.alloc(Number(size), 'x'));
      }
    });
  });
  afterAll(() => server.close());

  const get = (
    path: string,
    { binary = false, ...options }: { binary?: boolean } & Partial<DirectTransportOptions> = {},
  ): Promise<NormalizedResponse> =>
    withAllowedHosts('127.0.0.1', () =>
      new DirectTransport({ scheme: { type: 'none' }, credential: { type: 'none' }, ...options }).send({
        method: 'GET',
        url: `http://127.0.0.1:${server.port}/${path}`,
        headers: {},
        ...(binary ? { responseType: 'binary' } : {}),
      }),
    );
  const refusal = (mb: string): object => ({
    code: 'http_error',
    retryable: false,
    message: `http://127.0.0.1:${server.port} answered with more than ${mb} MB, the most a step can read. Ask it for less, for example with a filter or smaller pages.`,
  });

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
        code: 'http_error',
        retryable: false,
        message: `http://127.0.0.1:${server.port} sent a file larger than 25 MB, the most a step can read.`,
      });
    });
  });

  it('holds for a fetch that only hands the body over whole', async () => {
    const fetchImpl = fakeFetch(() => fakeResponse(200, 'é'.repeat(2_001), {}));
    await withEnv(setting, async () => {
      await expect(get('', { fetchImpl })).rejects.toMatchObject({ code: 'http_error' });
    });
    expect((await get('', { fetchImpl })).data).toBe('é'.repeat(2_001));
  });
});
