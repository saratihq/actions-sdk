import { createHash } from 'node:crypto';

import { newItem as httpItem } from '../actions/http/new-item.polling';
import { newItem as rssItem } from '../actions/rss/new-item.polling';
import { newRow } from '../actions/sheets/new-row.polling';
import { newChannel } from '../actions/slack/new-channel.polling';
import { newTask } from '../actions/todoist/new-task.polling';
import { FakeTransport, stubAuth } from '../testing/fakes';
import { MemoryStore } from '../testing/memory-store';
import { MAX_TRACKED, SeenKeys } from './seen-keys';

const ids = (count: number, from = 0): string[] => Array.from({ length: count }, (_, i) => `n${from + i}`);

/** A store that counts what is written to it. */
class CountingStore extends MemoryStore {
  readonly written: string[] = [];
  override set(key: string, value: unknown): Promise<void> {
    this.written.push(key);
    return super.set(key, value);
  }
}

/** One check of a list by every version up to 0.4.0. */
function earlierCheck(seen: string[], list: string[], cap: number): { fresh: string[]; seen: string[] } {
  const known = new Set(seen);
  const fresh = [...new Set(list)].filter((key) => !known.has(key));
  return { fresh, seen: [...fresh, ...seen].slice(0, cap) };
}

interface ListTrigger {
  name: string;
  /** What an earlier version had room for. */
  cap: number;
  /** Where the memory of the list is kept. */
  key: string;
  poll: (list: string[], store: MemoryStore) => Promise<string[]>;
}

const answer = (data: unknown) => stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data })));

const LISTS: ListTrigger[] = [
  {
    name: 'http.new_item',
    cap: 1000,
    key: 'seen',
    async poll(list, store) {
      const auth = answer(list.map((id) => ({ id })));
      const { events } = await httpItem.runPoll({
        auth,
        props: { url: 'https://api.example.com/items' },
        store,
      });
      return events.map((item) => (item as unknown as { id: string }).id);
    },
  },
  {
    name: 'rss.new_item',
    cap: 1000,
    key: 'seen',
    async poll(list, store) {
      const items = list.map((id) => `<item><guid>${id}</guid><title>${id}</title></item>`).join('');
      const auth = answer(`<rss version="2.0"><channel><title>t</title>${items}</channel></rss>`);
      const { events } = await rssItem.runPoll({
        auth,
        props: { url: 'https://example.com/feed' },
        store,
      });
      return events.map((item) => item.title);
    },
  },
  {
    name: 'sheets.new_row',
    cap: 5000,
    key: 'seenRowHashes',
    async poll(list, store) {
      const auth = answer({ values: [['Name'], ...list.map((id) => [id])] });
      const { events } = await newRow.runPoll({
        auth,
        props: { spreadsheetId: 's', range: 'Sheet1' },
        store,
      });
      return events.map((row) => row.cells[0] as string);
    },
  },
];

describe.each(LISTS)('$name over a long list', ({ cap, key, poll }) => {
  /** The keys this trigger remembers for a list, as an earlier version would write them. */
  async function keysOf(list: string[]): Promise<string[]> {
    const keys: string[] = [];
    for (let from = 0; from < list.length; from += 500) {
      const store = new MemoryStore();
      await poll(list.slice(from, from + 500), store);
      keys.push(...(await store.get<string[]>(key))!);
    }
    return keys;
  }

  it.each([cap - 1, cap, cap + 10, cap * 4])(
    'starts nothing for a list of %i that does not change',
    async (n) => {
      const store = new CountingStore();
      const list = ids(n);
      await poll(list, store);
      store.written.length = 0;
      for (let check = 0; check < 5; check += 1) expect(await poll(list, store)).toEqual([]);
      expect(store.written.filter((name) => name !== 'lastPolledAt')).toEqual([]);
    },
  );

  it('starts each new item once while the list grows past the earlier room', async () => {
    const store = new MemoryStore();
    await poll(ids(cap - 2), store);
    for (let n = cap - 1; n <= cap + 4; n += 1) expect(await poll(ids(n), store)).toEqual([`n${n - 1}`]);
    // New ones on top of what is known: the lowest is the oldest.
    expect(await poll([...ids(3, 90_000), ...ids(cap + 4)], store)).toEqual(ids(3, 90_000).reverse());
    expect(await poll(ids(cap + 4), store)).toEqual([]);
  });

  it('keeps what it knows when the list comes back empty or cut short', async () => {
    const store = new MemoryStore();
    const list = ids(cap + 10);
    await poll(list, store);
    expect(await poll([], store)).toEqual([]);
    expect(await poll(['new', ...list.slice(0, 20)], store)).toEqual(['new']);
    expect(await poll(list, store)).toEqual([]);
  });

  it('takes a list an earlier version had partly forgotten as known once, then starts what is new', async () => {
    const list = ids(cap + 10);
    const keys = await keysOf(list);
    const first = earlierCheck([], keys, cap);
    const second = earlierCheck(first.seen, keys, cap);
    expect(second.fresh).toHaveLength(10);

    const store = new MemoryStore();
    await store.set(key, second.seen);
    await store.set('lastPolledAt', '2026-12-01T00:00:00.000Z');
    expect(await poll(list, store)).toEqual([]);
    expect(await poll([...list, 'new'], store)).toEqual(['new']);
    expect(await poll([...list, 'new'], store)).toEqual([]);
  });

  it('starts what is new right away when an earlier version still knew the whole list', async () => {
    const store = new MemoryStore();
    await poll(ids(cap - 200), store);
    const known = (await store.get<string[]>(key))!;
    expect(known).toHaveLength(cap - 200);
    const started = [];
    for (let check = 0; check < 4; check += 1) started.push(...(await poll(ids(cap + 100), store)));
    expect(started).toEqual(ids(300, cap - 200));
  });

  it('refuses a list too long to keep track of, starts nothing and forgets nothing', async () => {
    const store = new MemoryStore();
    await poll(ids(5), store);
    const before = JSON.stringify(store.snapshot());
    await expect(poll(ids(MAX_TRACKED + 1), store)).rejects.toThrow(
      'this list holds 100,001 items, more than the 100,000 a trigger can keep track of. Use a shorter list or a smaller range.',
    );
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it('leaves a memory with which an earlier version starts nothing old', async () => {
    const short = new MemoryStore();
    const list = ids(cap - 1);
    await poll(list, short);
    expect(earlierCheck((await short.get<string[]>(key))!, await keysOf(list), cap).fresh).toEqual([]);

    const long = new MemoryStore();
    await poll(ids(cap), long);
    const value = (await long.get<string[]>(key))!;
    expect(() => new Set(value)).toThrow(TypeError);
    expect(() => [...value]).toThrow(TypeError);
  });
});

describe('sheets.new_row with blank and repeated rows', () => {
  const cap = 5000;
  const key = 'seenRowHashes';
  type Row = string[];
  const rows = (count: number, row: (i: number) => Row): Row[] =>
    Array.from({ length: count }, (_, i) => row(i));
  const keysOf = (list: Row[]): string[] =>
    list.map((cells) => createHash('sha256').update(JSON.stringify(cells)).digest('hex').slice(0, 32));

  async function poll(list: Row[], store: MemoryStore): Promise<Row[]> {
    const auth = answer({ values: [['Name'], ...list] });
    const { events } = await newRow.runPoll({ auth, props: { spreadsheetId: 's', range: 'Sheet1' }, store });
    return events.map((event) => event.cells as Row);
  }

  /** What every version up to 0.4.0 leaves when it is set up on `list` and then checks it `checks` times. */
  function earlierSetup(list: Row[], checks: number): string[] {
    let seen = keysOf(list).slice(0, cap);
    for (let check = 0; check < checks; check += 1) seen = earlierCheck(seen, keysOf(list), cap).seen;
    return seen;
  }

  describe.each<[string, Row[]]>([
    ['6,000 rows, every fifth blank', rows(6000, (i) => (i % 5 === 4 ? [] : [`r${i}`]))],
    ['5,300 rows, 400 of them repeats', rows(5300, (i) => [`r${i < 400 ? 0 : i}`])],
    ['12,000 rows, 4,000 different', rows(12_000, (i) => [`r${Math.floor(i / 3)}`])],
    ['6,000 different rows', rows(6000, (i) => [`r${i}`])],
  ])('%s', (_shape, list) => {
    it.each([0, 1, 3])('starts nothing old at the update, %i checks after the set up', async (checks) => {
      const store = new MemoryStore();
      await store.set(key, earlierSetup(list, checks));
      await store.set('lastPolledAt', '2026-12-01T00:00:00.000Z');
      expect(await poll(list, store)).toEqual([]);
      expect(await poll([...list, ['new']], store)).toEqual([['new']]);
      expect(await poll([...list, ['new']], store)).toEqual([]);
    });

    it('starts nothing old when it goes back to an earlier version and forward again', async () => {
      const store = new MemoryStore();
      await poll(list, store);
      const own = (await store.get<string[]>(key))!;
      const grown = [...list, ['while back']];
      if (Array.isArray(own)) {
        const back = earlierCheck(own, keysOf(grown), cap);
        expect(back.fresh).toEqual(keysOf([['while back']]));
        await store.set(key, back.seen);
      } else {
        expect(() => new Set(own)).toThrow(TypeError);
        await store.set(key, earlierSetup(grown, 0));
      }
      expect(await poll(grown, store)).toEqual([]);
      expect(await poll([...grown, ['new']], store)).toEqual([['new']]);
    });

    it('starts nothing old when an earlier version it went back to was set up again', async () => {
      const store = new MemoryStore();
      await store.set(key, earlierSetup(list, 0));
      await store.set('lastPolledAt', '2026-12-01T00:00:00.000Z');
      await poll(list, store);
      await store.set(key, earlierSetup(list, 2));
      expect(await poll(list, store)).toEqual([]);
    });
  });
});

describe('the memory of seen keys', () => {
  it('knows a full memory of its own from one an earlier version cut', async () => {
    const store = new MemoryStore();
    await (await SeenKeys.load(store)).remember(ids(600));
    await (await SeenKeys.load(store)).remember(ids(600, 600));
    const own = (await store.get<string[]>('seen'))!;
    expect(own).toHaveLength(1000);
    expect((await SeenKeys.load(store)).forgotPartOf(ids(1500))).toBe(false);

    await store.set('seen', earlierCheck(own, ids(1, 5000), 1000).seen);
    const cut = await SeenKeys.load(store);
    expect(cut.forgotPartOf(ids(1500))).toBe(true);
    expect(cut.forgotPartOf(ids(1000))).toBe(false);
  });

  it('never drops a key the present list holds, however many came and went', async () => {
    const store = new MemoryStore();
    const staying = ids(500);
    for (let round = 1; round <= 5; round += 1) {
      await (await SeenKeys.load(store)).remember([...ids(300, round * 1000), ...staying]);
    }
    const seen = await SeenKeys.load(store);
    expect(staying.filter((key) => !seen.has(key))).toEqual([]);
  });

  it('holds a full list and what came before it in under a megabyte', async () => {
    const store = new MemoryStore();
    await (await SeenKeys.load(store)).remember(ids(MAX_TRACKED));
    await (await SeenKeys.load(store)).remember(ids(MAX_TRACKED, MAX_TRACKED));
    expect(JSON.stringify(await store.get('seen')).length).toBeLessThan(1_000_000);
  });
});

describe('todoist.new_task over a long list', () => {
  const page = 200;
  async function poll(list: string[], store: MemoryStore): Promise<string[]> {
    const transport = new FakeTransport((req) => {
      const from = Number(new URL(req.url).searchParams.get('cursor') ?? 0);
      const next = from + page < list.length ? String(from + page) : null;
      const results = list.slice(from, from + page).map((id) => ({ id, content: id }));
      return { status: 200, headers: {}, data: { results, next_cursor: next } };
    });
    const { events } = await newTask.runPoll({ auth: stubAuth(transport, 'oauth2'), props: {}, store });
    return events.map((task) => task.id);
  }

  it('starts a task added after the first 200, and no old one when a task is done', async () => {
    const store = new MemoryStore();
    await poll(ids(450), store);
    expect(await poll([...ids(450), 'new'], store)).toEqual(['new']);
    expect(await poll([...ids(430, 20), 'new'], store)).toEqual([]);
  });

  it('takes the tasks an earlier version never read as known once', async () => {
    const store = new MemoryStore();
    await store.set('seen', ids(200));
    await store.set('lastPolledAt', '2026-12-01T00:00:00.000Z');
    expect(await poll(ids(450), store)).toEqual([]);
    expect(await poll(['new', ...ids(450)], store)).toEqual(['new']);
  });

  it('starts none of them either when the first check after the update stops half-way', async () => {
    const store = new CountingStore();
    await store.set('seen', ids(200));
    await store.set('lastPolledAt', '2026-12-01T00:00:00.000Z');
    const write = store.set.bind(store);
    let left = 1;
    store.set = (key, value) => (left-- > 0 ? write(key, value) : Promise.reject(new Error('stopped')));
    await expect(poll(ids(450), store)).rejects.toThrow('stopped');
    store.set = write;
    expect(await poll(ids(450), store)).toEqual([]);
  });

  it('starts a new task right away after an earlier version that read the whole list', async () => {
    const store = new MemoryStore();
    await store.set('seen', ids(150));
    await store.set('lastPolledAt', '2026-12-01T00:00:00.000Z');
    expect(await poll(['new', ...ids(150)], store)).toEqual(['new']);
  });
});

describe('slack.new_channel', () => {
  it('keeps the channels it knows when the list comes back empty', async () => {
    const store = new CountingStore();
    const poll = async (list: string[]): Promise<string[]> => {
      const channels = list.map((id) => ({ id, name: id, is_private: false, is_archived: false }));
      const auth = answer({ ok: true, channels, response_metadata: { next_cursor: '' } });
      return (await newChannel.runPoll({ auth, props: {}, store })).events.map((channel) => channel.id);
    };
    await poll(ids(1500));
    store.written.length = 0;
    expect(await poll([])).toEqual([]);
    expect(await poll(ids(1500))).toEqual([]);
    expect(store.written.filter((name) => name !== 'lastPolledAt')).toEqual([]);
    expect(await poll(['new', ...ids(1500)])).toEqual(['new']);
  });
});
