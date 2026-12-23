import { createDirectAuth } from '../../core/auth-factories';
import { guardedFetch } from '../../core/http/guarded-fetch';
import type { FetchLike } from '../../core/http/types';
import { type LoopbackServer, startLoopbackServer, withAllowedHosts } from '../../testing/loopback-server';
import { MemoryStore } from '../../testing/memory-store';
import { outlookAuth } from './common';
import { STEP_OUTPUT_ENV } from '../../core/limits';
import { newEmail } from './new-email.polling';

interface Mail {
  id: string;
  received: number;
  visibleAt: number;
  deleted: boolean;
  /** The folder it is in; the inbox unless said otherwise. */
  folder?: string;
  preview?: string;
}

const GRAPH = 'https://graph.microsoft.com';
const at = (hms: string): number => Date.parse(`2026-10-01T${hms}Z`);
const wholeSecond = (ms: number): string =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000', '');

/** Graph's mail on loopback, one folder's or with `/me/messages` every folder's: live `$skip` paging over what is visible and not deleted at the controlled clock. */
describe('outlook.new_email against a live-paging Graph on loopback (controlled clock)', () => {
  let server: LoopbackServer;
  let mails: Mail[];
  let now: number;

  beforeEach(async () => {
    mails = [];
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
    server = await startLoopbackServer((_req, res, hit) => {
      const url = new URL(hit.url, GRAPH);
      const since = Date.parse(url.searchParams.get('$filter')?.replace('receivedDateTime ge ', '') ?? '');
      const desc = url.searchParams.get('$orderby') === 'receivedDateTime desc';
      const top = Number(url.searchParams.get('$top') ?? 10);
      const skip = Number(url.searchParams.get('$skip') ?? 0);
      const folder = /\/mailFolders\/([^/]+)\/messages$/.exec(url.pathname)?.[1];
      const listed = mails
        .filter((m) => !folder || (m.folder ?? 'inbox') === folder)
        .filter((m) => !m.deleted && m.visibleAt <= now && Math.floor(m.received / 1000) * 1000 >= since)
        .sort((a, b) => (desc ? b.received - a.received : a.received - b.received));
      const page = listed.slice(skip, skip + top);
      const next = new URL(`${GRAPH}${url.pathname}${url.search}`);
      next.searchParams.set('$skip', String(skip + top));
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          value: page.map((m) => ({
            id: m.id,
            receivedDateTime: wholeSecond(m.received),
            bodyPreview: m.preview,
          })),
          ...(skip + top < listed.length ? { '@odata.nextLink': next.toString() } : {}),
        }),
      );
    });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await server.close();
  });

  const toLoopback: FetchLike = (input, init) =>
    guardedFetch(String(input).replace(GRAPH, `http://127.0.0.1:${server.port}`), init);

  const mail = (id: string, received: number, lagMs = 0): void => {
    mails.push({ id, received, visibleAt: received + lagMs, deleted: false });
  };

  /** Run each poll at its instant; return every id each poll emitted. */
  async function pollAt(instants: number[]): Promise<string[]> {
    const store = new MemoryStore();
    const auth = createDirectAuth(
      outlookAuth,
      { type: 'bearer', token: 'tok-loopback' },
      { fetchImpl: toLoopback },
    );
    const delivered: string[] = [];
    for (const instant of instants) {
      now = instant;
      jest.setSystemTime(instant);
      const { events } = await withAllowedHosts('127.0.0.1', () =>
        newEmail.runPoll({ auth, props: {}, store }),
      );
      delivered.push(...events.map((e) => e.id));
    }
    expect(server.hits.every((h) => h.headers.authorization === 'Bearer tok-loopback')).toBe(true);
    return delivered;
  }

  const lost = (delivered: string[]): string[] =>
    mails.map((m) => m.id).filter((id) => !delivered.includes(id));
  const everyMinute = (from: number, count: number): number[] =>
    Array.from({ length: count }, (_, i) => from + i * 60_000);

  it('L1: a 1,500-message backlog after a 2 h outage, with 40 delivered messages purged mid-drain, loses nothing', async () => {
    for (let i = 0; i < 1500; i += 1) mail(`m${i}`, at('08:00:01') + Math.floor((i * 7_198_000) / 1500));
    const polls = [at('08:00:00'), ...everyMinute(at('10:00:00'), 17)];
    const store = new MemoryStore();
    const auth = createDirectAuth(
      outlookAuth,
      { type: 'bearer', token: 'tok-loopback' },
      { fetchImpl: toLoopback },
    );
    const delivered: string[] = [];
    for (const instant of polls) {
      if (instant > at('10:00:30')) for (const m of mails.slice(0, 40)) m.deleted = true;
      now = instant;
      jest.setSystemTime(instant);
      const { events } = await withAllowedHosts('127.0.0.1', () =>
        newEmail.runPoll({ auth, props: {}, store }),
      );
      delivered.push(...events.map((e) => e.id));
    }
    expect(lost(delivered)).toEqual([]);
    expect(new Set(delivered).size).toBe(delivered.length);
  });

  it('L2: a 1,200-message burst in 90 s plus a message visible 85 s after it was received loses nothing', async () => {
    for (let i = 0; i < 1200; i += 1) mail(`b${i}`, at('09:00:05') + Math.floor((i * 90_000) / 1200));
    mail('late', at('09:00:30'), 85_000);
    expect(lost(await pollAt(everyMinute(at('09:00:00'), 16)))).toEqual([]);
  });

  it('L2b: 2-minute polls whose first read fills the window to the live edge, and a message 3.5 s late, lose nothing', async () => {
    for (let i = 0; i < 490; i += 1) mail(`e${i}`, at('09:00:01') + Math.floor((i * 109_000) / 490));
    for (let i = 0; i < 30; i += 1) mail(`t${i}`, at('09:01:58'));
    mail('late', at('09:01:57'), 3_500);
    const polls = Array.from({ length: 9 }, (_, i) => at('09:00:00') + i * 120_000);
    expect(lost(await pollAt(polls))).toEqual([]);
  });

  it('L4: only what arrives in the inbox starts a run, once, wherever it is moved to', async () => {
    const store = new MemoryStore();
    const auth = createDirectAuth(
      outlookAuth,
      { type: 'bearer', token: 'tok-loopback' },
      { fetchImpl: toLoopback },
    );
    const check = async (instant: number): Promise<string[]> => {
      now = instant;
      jest.setSystemTime(instant);
      const { events } = await withAllowedHosts('127.0.0.1', () =>
        newEmail.runPoll({ auth, props: {}, store }),
      );
      return events.map(({ id }) => id);
    };
    expect(await check(at('09:00:00'))).toEqual([]);
    mail('received', at('09:00:10'));
    for (const folder of ['drafts', 'sentitems', 'junkemail', 'archive']) {
      mail(folder, at('09:00:20'));
      mails.at(-1)!.folder = folder;
    }
    expect(await check(at('09:01:00'))).toEqual(['received']);
    // Graph gives a mail that is moved a new id.
    Object.assign(mails[0]!, { id: 'received-moved', folder: 'deleteditems' });
    expect(await check(at('09:02:00'))).toEqual([]);
  });

  it('L3: answers over the size limit are asked for again in smaller pages, and a message over it alone is named by the one before', async () => {
    const before = process.env[STEP_OUTPUT_ENV];
    process.env[STEP_OUTPUT_ENV] = '10000'; // an answer may hold four times that
    try {
      for (let i = 0; i < 60; i += 1) mail(`m${i}`, at('09:00:05') + i * 500);
      for (const m of mails) m.preview = 'x'.repeat(2_000);
      expect(await pollAt(everyMinute(at('09:00:00'), 3))).toEqual(mails.map((m) => m.id));
      const asked = server.hits.map((h) => new URL(h.url, GRAPH).searchParams.get('$top'));
      expect(new Set(asked)).toEqual(new Set(['50', '25', '12']));

      mails[20]!.preview = 'x'.repeat(50_000);
      await expect(pollAt(everyMinute(at('09:00:00'), 2))).rejects.toThrow(
        /One item is too large for a trigger to read.*right after m19\./,
      );
    } finally {
      if (before === undefined) delete process.env[STEP_OUTPUT_ENV];
      else process.env[STEP_OUTPUT_ENV] = before;
    }
  });
});
