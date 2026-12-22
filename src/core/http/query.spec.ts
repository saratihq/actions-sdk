import { FakeTransport, stubAuth } from '../../testing/fakes';
import { parseUrl } from '../../actions/http';
import { slugify } from '../../actions/text';
import { createDirectAuth } from '../auth-factories';
import { HttpClient } from './client';
import { guardedFetch } from './guarded-fetch';
import { readQuery, setParam } from './query';
import type { FetchLike } from './types';

const auth = stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data: {} })));

/** Deterministic texts over a small alphabet, so every odd neighbourhood comes up. */
function texts(alphabet: string[], count: number, longest: number): string[] {
  let seed = 7;
  const next = (below: number): number => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: next(longest + 1) }, () => alphabet[next(alphabet.length)]).join(''),
  );
}

async function within<T>(ms: number, run: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  const result = await run();
  expect(performance.now() - started).toBeLessThan(ms);
  return result;
}

describe('readQuery', () => {
  it('reads what url.searchParams reads', () => {
    const queries = texts(['a', 'b', '=', '&', '?', '+', '%', '%41', '%zz', 'é', '😀', ' '], 20_000, 9);
    for (const query of queries) {
      const url = new URL(`https://a.example/?${query}`);
      expect([...readQuery(url.search)]).toEqual([...url.searchParams]);
    }
  });

  it('sets a parameter as url.searchParams.set does', () => {
    for (const query of texts(['page', 'a', '=', '&', '?', '+', '%20', '2'], 5_000, 9)) {
      const mine = new URL(`https://a.example/x?${query}#h`);
      const node = new URL(mine);
      setParam(mine, 'page', '3 & 4');
      node.searchParams.set('page', '3 & 4');
      expect(mine.href).toBe(node.href);
    }
  });
});

describe('a large input is gone over in one pass', () => {
  it('Parse URL reads a million parameters', async () => {
    const { query } = await within(2_000, () =>
      parseUrl.execute({ auth, props: { url: `https://a.example/?${'a&'.repeat(1_000_000)}` } }),
    );
    expect(query).toEqual({ a: '' });
  });

  it('Slugify takes a letter with a million marks', async () => {
    const marks = '\u0301'.repeat(500_000) + '\u0323'.repeat(500_000);
    const { slug } = await within(2_000, () =>
      slugify.execute({ auth, props: { text: `Cafe${marks} noir` } }),
    );
    expect(slug).toBe('cafe-noir');
  });

  it.each([
    ['allowed', `a${' '.repeat(1_000_000)}b`, undefined],
    ['refused', `a${' '.repeat(1_000_000)}\nb`, 'header "x-title" has a line break'],
  ])('a header value is %s', async (_, value, refusal) => {
    const sent = within(2_000, () =>
      guardedFetch('https://127.0.0.1/', { headers: { 'x-title': value } }).catch(
        (err: Error) => err.message,
      ),
    );
    // One that passes the check goes on to the address, which is refused.
    expect(await sent).toContain(refusal ?? '127.0.0.1');
  });

  it('an address the connection adds its key to', async () => {
    const seen: string[][] = [];
    const fetchImpl: FetchLike = (_, init) => {
      seen.push([...(init?.credentialParams ?? [])]);
      return Promise.resolve(new Response('{}') as never);
    };
    const keyed = createDirectAuth(
      { type: 'apiKey', in: 'query', name: 'key', origins: ['https://a.example'] },
      { type: 'apiKey', value: 'secret-value' },
      { fetchImpl },
    );
    const names = Array.from({ length: 100_000 }, (_, i) => `p${i}`).join('&');
    await within(3_000, () => new HttpClient().get(`https://a.example/?${names}&key=mine`, { auth: keyed }));
    expect(seen).toEqual([['key']]);
  });
});
