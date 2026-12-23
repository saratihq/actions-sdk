import { FakeTransport, stubAuth } from '../testing/fakes';
import { MemoryStore } from '../testing/memory-store';
import { defineTrigger } from './trigger';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-01T09:00:00.000Z');

interface Item {
  id: string;
  at: number;
  /** When the app first lists it, if not at once. */
  shownAt?: number;
}

/** A trigger over `items` as their app would list them, with `earlier` always in front, and how many pages it handed out. */
function backlog(items: Item[], pageSize = 100, earlier: Item[] = []) {
  const asked = { pages: 0, since: [] as number[] };
  const trigger = defineTrigger({
    type: 'demo.new_item',
    strategy: 'polling',
    name: 'New item',
    description: 'Demo.',
    auth: { type: 'none' },
    props: {},
    async *pagesSince({ since }): AsyncGenerator<Item[]> {
      asked.since.push(since);
      const hits = [
        ...earlier,
        ...items
          .filter((item) => item.at >= since && (item.shownAt ?? 0) <= Date.now())
          .sort((a, b) => a.at - b.at),
      ];
      for (let from = 0; from < hits.length; from += pageSize) {
        asked.pages += 1;
        yield await Promise.resolve(hits.slice(from, from + pageSize));
      }
    },
    createdAt: (item) => item.at,
    dedupeKey: (item) => item.id,
  });
  const store = new MemoryStore();
  const poll = () => trigger.runPoll({ auth: stubAuth(new FakeTransport(() => never())), props: {}, store });
  return { asked, store, poll, items };
}

function never(): never {
  throw new Error('no request expected');
}

const many = (name: string, count: number, at: (i: number) => number): Item[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${name}${i}`, at: at(i) }));

describe('a trigger that reads on from where it stopped', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START, doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'nextTick'] });
  });
  afterEach(() => jest.useRealTimers());

  it('returns at most 100 events, says whether more wait, and reads no further than it needs', async () => {
    const app = backlog([]);
    await app.poll();
    app.items.push(...many('a', 1_000, (i) => START + 1 + i));
    jest.setSystemTime(START + 5 * MINUTE);
    const counts = [];
    for (let i = 0; i < 11; i += 1) {
      const { events, more } = await app.poll();
      counts.push([events.length, more]);
      jest.setSystemTime(Date.now() + MINUTE);
    }
    expect(counts).toEqual([...Array.from({ length: 9 }, () => [100, true]), [100, false], [0, false]]);
    // One page of new items and the edge of the next, not the ten that wait.
    expect(app.asked.pages).toBeLessThanOrEqual(2 * 11);
  });

  it('gets past more items of one moment than a poll returns, however many it knows already', async () => {
    const app = backlog([]);
    await app.poll();
    app.items.push(...many('a', 2_500, () => START + 1), { id: 'after', at: START + 2 });
    jest.setSystemTime(START + HOUR);
    const ids = [];
    for (let i = 0; i < 26; i += 1) ids.push(...(await app.poll()).events.map((item) => item.id));
    expect(new Set(ids).size).toBe(2_501);
    expect(ids).toHaveLength(2_501);
    expect(ids.at(-1)).toBe('after');
  });

  it('fails with a reason, and stays where it is, when one moment holds more than it can read', async () => {
    const app = backlog([], 1);
    await app.poll();
    app.items.push(...many('a', 101, () => START + 1));
    jest.setSystemTime(START + HOUR);
    expect((await app.poll()).events).toHaveLength(100);
    const before = app.store.snapshot();
    await expect(app.poll()).rejects.toMatchObject({
      code: 'pagination_limit',
      retryable: false,
      message: expect.stringMatching(/^more than 100 items were created at about the same time/) as string,
    });
    expect(app.store.snapshot()).toEqual(before);
  });

  it('counts what the app sent along from before when it can read no further', async () => {
    const earlier: Item[] = [];
    const app = backlog([], 1, earlier);
    await app.poll();
    earlier.push(...many('old', 99, (i) => START - HOUR + i));
    app.items.push(...many('a', 2, () => START + 1));
    jest.setSystemTime(START + HOUR);
    expect((await app.poll()).events).toHaveLength(1);
    await expect(app.poll()).rejects.toThrow(/^more than 100 items/);
  });

  it('passes over known items that fill all it can read, when their time moves on', async () => {
    const app = backlog([], 1);
    await app.poll();
    for (const second of [1, 2]) {
      app.items.push(...many(`${second}-`, 50, (i) => START + second * 1_000 - 100 + i));
      jest.setSystemTime(START + second * 1_000);
      expect((await app.poll()).events).toHaveLength(50);
    }
    app.items.push({ id: 'after', at: START + 50_000 });
    jest.setSystemTime(START + HOUR);
    expect((await app.poll()).events).toEqual([]);
    expect((await app.poll()).events.map((item) => item.id)).toEqual(['after']);
  });

  it('finds an item the app lists late while it is still working through a burst', async () => {
    const app = backlog([]);
    await app.poll();
    app.items.push(...many('a', 250, (i) => START + 30_000 + i));
    app.items.push({ id: 'late', at: START + 29_000, shownAt: START + 70_000 });
    const ids = [];
    for (let i = 1; i <= 4; i += 1) {
      jest.setSystemTime(START + i * MINUTE);
      ids.push(...(await app.poll()).events.map((item) => item.id));
    }
    expect(ids).toHaveLength(251);
    expect(ids).toContain('late');
  });

  it.each([
    ['ten minutes ahead of', 10 * MINUTE],
    ['ten minutes behind', -10 * MINUTE],
  ])('loses nothing and repeats nothing with a clock %s the app’s', async (_, off) => {
    const app = backlog([]);
    await app.poll();
    let real = START + HOUR;
    const ids = [];
    for (let i = 0; i < 12; i += 1) {
      app.items.push(...many(`${i}-`, 150, (n) => real - MINUTE + 1 + n * 300));
      jest.setSystemTime(real + off);
      ids.push(...(await app.poll()).events.map((item) => item.id));
      real += MINUTE;
    }
    for (let i = 0; i < 8; i += 1) {
      jest.setSystemTime(real + off);
      ids.push(...(await app.poll()).events.map((item) => item.id));
      real += MINUTE;
    }
    expect(ids).toEqual(app.items.map((item) => item.id));
  });

  it('is not led past new items by one dated in the future', async () => {
    const app = backlog([]);
    await app.poll();
    app.items.push({ id: 'future', at: START + 400 * 24 * HOUR });
    jest.setSystemTime(START + MINUTE);
    expect((await app.poll()).events.map((item) => item.id)).toEqual(['future']);
    app.items.push({ id: 'today', at: START + 90_000 });
    jest.setSystemTime(START + 2 * MINUTE);
    expect((await app.poll()).events.map((item) => item.id)).toEqual(['today']);
    expect((await app.poll()).events).toEqual([]);
  });

  it('starts nothing for what the app sends along from before', async () => {
    const earlier: Item[] = [];
    const app = backlog([], 100, earlier);
    await app.poll();
    earlier.push(...many('old', 5_000, (i) => START - HOUR + i));
    app.items.push({ id: 'new', at: START + 1 });
    jest.setSystemTime(START + 5 * MINUTE);
    expect((await app.poll()).events.map((item) => item.id)).toEqual(['new']);
  });
});
