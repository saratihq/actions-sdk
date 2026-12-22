import { FakeTransport, stubAuth } from '../../testing/fakes';
import { withEnv } from '../../testing/loopback-server';
import { STEP_OUTPUT_ENV } from '../limits';
import { HttpClient } from './client';
import { cursorInBody, linkHeader, paginate } from './pagination';
import type { NormalizedResponse } from './types';

function res(data: unknown, headers: Record<string, string> = {}): NormalizedResponse {
  return { status: 200, headers, data };
}

describe('paginate — cursor in body (Slack shape)', () => {
  it('follows response_metadata.next_cursor to completion', async () => {
    const transport = new FakeTransport((_, i) =>
      i === 0
        ? res({ items: [1, 2], response_metadata: { next_cursor: 'CUR2' } })
        : res({ items: [3], response_metadata: { next_cursor: '' } }),
    );
    const http = new HttpClient();
    const items = await paginate<number>({
      http,
      auth: stubAuth(transport),
      url: 'https://api.test/list',
      query: { limit: 2 },
      extractItems: (r) => (r.data as { items: number[] }).items,
      nextPage: cursorInBody({ cursorPath: ['response_metadata', 'next_cursor'], cursorParam: 'cursor' }),
    });
    expect(items).toEqual([1, 2, 3]);
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1]?.url).toContain('cursor=CUR2');
    // The prior query is preserved alongside the new cursor.
    expect(transport.requests[1]?.url).toContain('limit=2');
  });

  it('stops at maxItems and slices', async () => {
    const transport = new FakeTransport(() =>
      res({ items: [1, 2, 3], response_metadata: { next_cursor: 'x' } }),
    );
    const http = new HttpClient();
    const items = await paginate<number>({
      http,
      auth: stubAuth(transport),
      url: 'https://api.test/list',
      extractItems: (r) => (r.data as { items: number[] }).items,
      nextPage: cursorInBody({ cursorPath: ['response_metadata', 'next_cursor'], cursorParam: 'cursor' }),
      maxItems: 2,
    });
    expect(items).toEqual([1, 2]);
    expect(transport.requests).toHaveLength(1);
  });
});

describe('paginate — Link header (GitHub shape)', () => {
  it('follows rel="next" until the header is absent', async () => {
    const transport = new FakeTransport((_, i) =>
      i === 0
        ? res([{ id: 1 }, { id: 2 }], { link: '<https://api.test/list?page=2>; rel="next"' })
        : res([{ id: 3 }]),
    );
    const http = new HttpClient();
    const items = await paginate<{ id: number }>({
      http,
      auth: stubAuth(transport),
      url: 'https://api.test/list?page=1',
      extractItems: (r) => (Array.isArray(r.data) ? (r.data as { id: number }[]) : []),
      nextPage: linkHeader('next'),
    });
    expect(items.map((i) => i.id)).toEqual([1, 2, 3]);
    expect(transport.requests[1]?.url).toBe('https://api.test/list?page=2');
  });

  const next = (link: string): string | null =>
    linkHeader()({ status: 200, headers: { link }, data: [] }, 'https://api.test/list');

  it('finds the next page among others, also when its address holds a comma', () => {
    const link =
      '<https://api.test/list?page=1>; rel="prev", <https://api.test/list?fields=a,b&page=3> ; rel="next", <https://api.test/list?page=9>; rel="last"';
    expect(next(link)).toBe('https://api.test/list?fields=a,b&page=3');
    expect(next('<https://api.test/list?page=9>; rel="last"')).toBeNull();
  });

  it.each(['<', '<a', '<a>', '<a>;rel="', '<a> '])('reads a long header of %j in one pass', (part) => {
    const started = Date.now();
    expect(next(part.repeat(200_000))).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('paginate — safety', () => {
  it('aborts with pagination_limit rather than looping forever', async () => {
    const transport = new FakeTransport(() =>
      res({ items: [1], response_metadata: { next_cursor: 'always' } }),
    );
    const http = new HttpClient();
    await expect(
      paginate<number>({
        http,
        auth: stubAuth(transport),
        url: 'https://api.test/list',
        extractItems: (r) => (r.data as { items: number[] }).items,
        nextPage: cursorInBody({ cursorPath: ['response_metadata', 'next_cursor'], cursorParam: 'cursor' }),
        maxPages: 3,
      }),
    ).rejects.toMatchObject({ code: 'pagination_limit' });
  });

  /** `pages` pages with the same items each, collected where a step may return 1,000 bytes. */
  const collect = (pages: number, items: unknown[]): Promise<unknown[]> => {
    const transport = new FakeTransport((_, i) => res({ items, next: i + 1 < pages ? `${i + 1}` : '' }));
    return withEnv({ [STEP_OUTPUT_ENV]: '1000' }, () =>
      paginate<unknown>({
        http: new HttpClient(),
        auth: stubAuth(transport),
        url: 'https://api.test/list',
        extractItems: (r) => (r.data as { items: unknown[] }).items,
        nextPage: cursorInBody({ cursorPath: ['next'], cursorParam: 'cursor' }),
      }),
    );
  };
  const refusal = (most: string): object => ({
    code: 'pagination_limit',
    retryable: false,
    detail: { code: 'answer_too_large' },
    message: `These pages hold more than ${most} together, the most a step can read. Ask for less, for example with a filter or a lower limit.`,
  });

  it('refuses pages that together hold more than one answer may', async () => {
    expect(await collect(4, ['x'.repeat(996)])).toHaveLength(4);
    await expect(collect(5, ['x'.repeat(996)])).rejects.toMatchObject(refusal('0 MB'));
  });

  it('refuses pages with too many lists and objects together', async () => {
    const items = Array.from({ length: 99 }, () => ({}));
    expect(await collect(5, items)).toHaveLength(495);
    await expect(collect(6, items)).rejects.toMatchObject(refusal('500 lists and objects'));
  });

  it('takes a page of any number of items', async () => {
    const transport = new FakeTransport(() => res(Array.from({ length: 300_000 }, (_, i) => i)));
    const items = await paginate<number>({
      http: new HttpClient(),
      auth: stubAuth(transport),
      url: 'https://api.test/list',
      extractItems: (r) => r.data as number[],
      nextPage: () => null,
    });
    expect(items).toHaveLength(300_000);
  });
});
