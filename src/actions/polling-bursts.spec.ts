import type { NormalizedRequest, NormalizedResponse } from '../core/http/types';
import type { TriggerStore } from '../core/trigger';
import { answerTooLarge } from '../core/limits';
import { FakeTransport, stubAuth } from '../testing/fakes';
import { MemoryStore } from '../testing/memory-store';
import { newContact } from './hubspot/new-contact.polling';
import { newConversation } from './intercom/new-conversation.polling';
import { newRecord } from './salesforce/new-record.polling';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-12-01T09:00:20.000Z');
/** How late each of these apps may list an item. */
const LATE = 5 * MINUTE;

interface Item {
  id: string;
  at: number;
  /** When the app's list first shows it; its creation unless said otherwise. */
  shownAt?: number;
}

const ok = (data: unknown): NormalizedResponse => ({ status: 200, headers: {}, data });
const refused = (message: string): NormalizedResponse => ({ status: 400, headers: {}, data: { message } });

function shown(items: Item[], order: 'id' | 'none' = 'none'): Item[] {
  return items
    .filter((item) => (item.shownAt ?? item.at) <= Date.now())
    .sort((a, b) => a.at - b.at || (order === 'id' ? a.id.localeCompare(b.id) : 0));
}

/** CRM search: `createdate` in ms, at most 10,000 results for one query. */
function hubspot(items: Item[], request: NormalizedRequest): NormalizedResponse {
  const body = request.body as {
    filterGroups: { filters: { operator: string; value: string }[] }[];
    limit: number;
    after?: string;
  };
  const [filter] = body.filterGroups[0]?.filters ?? [];
  const bound = Number(filter?.value);
  const hits = shown(items).filter((item) =>
    filter?.operator === 'GTE' ? item.at >= bound : item.at > bound,
  );
  const from = Number(body.after ?? 0);
  if (from + body.limit > 10_000) return refused('paging past 10,000 results');
  const next = from + body.limit;
  return ok({
    results: hits.slice(from, next).map((item) => {
      const createdAt = new Date(item.at).toISOString();
      return { id: item.id, createdAt, properties: { createdate: createdAt } };
    }),
    paging: next < hits.length ? { next: { after: String(next) } } : {},
  });
}

/** SOQL: `CreatedDate` to the second. */
function salesforce(items: Item[], request: NormalizedRequest): NormalizedResponse {
  const soql = new URL(request.url).searchParams.get('q') ?? '';
  const shape =
    /WHERE CreatedDate (>=?) (\S+?)(?: AND \(CreatedDate > (\S+) OR \(CreatedDate = (\S+) AND Id > '(\w+)'\)\))? ORDER BY CreatedDate ASC(, Id ASC)? LIMIT (\d+)$/.exec(
      soql,
    );
  if (!shape) return refused(`MALFORMED_QUERY: ${soql}`);
  const [, operator, since = '', later, same, id = '', byId, limit] = shape;
  const second = (at: number): number => Math.floor(at / SECOND) * SECOND;
  const hits = shown(
    items.map((item) => ({ ...item, shownAt: item.shownAt ?? item.at, at: second(item.at) })),
    byId ? 'id' : 'none',
  )
    .filter((item) => (operator === '>=' ? item.at >= Date.parse(since) : item.at > Date.parse(since)))
    .filter(
      (item) =>
        !later || !same || item.at > Date.parse(later) || (item.at === Date.parse(same) && item.id > id),
    );
  const records = hits.slice(0, Number(limit)).map((item) => ({
    attributes: { type: 'Lead' },
    Id: item.id,
    CreatedDate: new Date(item.at).toISOString().replace('Z', '+0000'),
  }));
  return ok({ totalSize: records.length, done: true, records });
}

interface IntercomQuery {
  operator: string;
  value: string | IntercomQuery[];
}

/** Conversation search; `byDay` answers as Intercom's contact search does, which knows days only. */
const intercom =
  (byDay: boolean) =>
  (items: Item[], request: NormalizedRequest): NormalizedResponse => {
    const body = request.body as unknown as {
      query: IntercomQuery;
      sort: { order: string };
      pagination: { per_page: number; starting_after?: string };
    };
    const day = (seconds: number): number => (byDay ? Math.floor(seconds / 86_400) : seconds);
    const matches = (query: IntercomQuery, seconds: number): boolean => {
      if (Array.isArray(query.value)) {
        const each = query.value.map((part) => matches(part, seconds));
        return query.operator === 'OR' ? each.some(Boolean) : each.every(Boolean);
      }
      const bound = day(Number(query.value));
      return query.operator === '=' ? day(seconds) === bound : day(seconds) > bound;
    };
    if (body.sort.order !== 'ascending') return refused('this stand-in only sorts ascending');
    const hits = shown(items).filter((item) => matches(body.query, Math.floor(item.at / SECOND)));
    const from = Number(body.pagination.starting_after ?? 0);
    const next = from + body.pagination.per_page;
    return ok({
      conversations: hits
        .slice(from, next)
        .map((item) => ({ id: item.id, created_at: Math.floor(item.at / SECOND) })),
      pages: next < hits.length ? { next: { starting_after: String(next) } } : {},
    });
  };

type Answer = (items: Item[], request: NormalizedRequest) => NormalizedResponse;

const SALESFORCE_PROPS = { instanceUrl: 'https://acme.my.salesforce.com', sobject: 'Lead' };

/** `already` is how many of the items an earlier version's memory holds, `unit` what it saved its cursor in, `earlierLag` how far back of that it looked, `quiet` how many requests a check takes once 702 items of one day are read. */
const APPS = [
  {
    name: 'hubspot.new_contact',
    trigger: newContact,
    props: {},
    answer: hubspot,
    already: 1_000,
    unit: 1,
    earlierLag: MINUTE,
    quiet: 1,
  },
  {
    name: 'salesforce.new_record',
    trigger: newRecord,
    props: SALESFORCE_PROPS,
    answer: salesforce,
    already: 200,
    unit: 1,
    earlierLag: 2 * SECOND,
    quiet: 1,
  },
  {
    name: 'intercom.new_conversation',
    trigger: newConversation,
    props: {},
    answer: intercom(false),
    already: 1_000,
    unit: SECOND,
    earlierLag: SECOND,
    quiet: 1,
  },
  {
    name: 'intercom.new_conversation, searching by day',
    trigger: newConversation,
    props: {},
    answer: intercom(true),
    already: 1_000,
    unit: SECOND,
    earlierLag: SECOND,
    quiet: 8,
  },
] satisfies {
  name: string;
  trigger: unknown;
  props: Record<string, unknown>;
  answer: Answer;
  already: number;
  unit: number;
  earlierLag: number;
  quiet: number;
}[];

const spread = (name: string, count: number, from: number, over: number): Item[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${name}${String(i).padStart(5, '0')}`,
    at: from + Math.floor((i * over) / count),
  }));

describe.each(APPS)(
  '$name — after a burst or a break',
  ({ trigger, props, answer, already, unit, earlierLag, quiet }) => {
    beforeEach(() => {
      jest.useFakeTimers({
        now: START,
        doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'nextTick'],
      });
    });
    afterEach(() => jest.useRealTimers());

    function watch(items: Item[], store: TriggerStore = new MemoryStore()) {
      let mostPerPage = Infinity;
      const transport = new FakeTransport((request) => {
        const response = answer(items, request);
        const text = JSON.stringify(response.data);
        if (items.filter(({ id }) => text.includes(id)).length > mostPerPage) {
          throw answerTooLarge('http_error', 'the app answered with more than 16 MB');
        }
        return response;
      });
      const limitPagesTo = (most: number): void => void (mostPerPage = most);
      const started: string[][] = [];
      const check = async (): Promise<string[]> => {
        const { events } = await trigger.runPoll({ auth: stubAuth(transport), props, store });
        const ids = events.map((event) => event.id);
        started.push(ids);
        return ids;
      };
      const checks = async (count: number): Promise<void> => {
        for (let i = 0; i < count; i += 1) {
          jest.setSystemTime(Date.now() + MINUTE);
          await check();
        }
      };
      return { items, transport, started, check, checks, limitPagesTo };
    }

    const inOrder = (items: Item[]): string[] =>
      [...items].sort((a, b) => a.at - b.at).map((item) => item.id);

    it('starts a run for every item of an import, and for what comes after it', async () => {
      const app = watch([]);
      await app.check();
      app.items.push(...spread('import', 1_500, START + 20 * SECOND, 900));
      await app.checks(20);
      expect(app.started.flat().sort()).toEqual(app.items.map((item) => item.id).sort());
      expect(Math.max(...app.started.map((ids) => ids.length))).toBe(100);

      app.items.push({ id: 'later', at: Date.now() + 10 * SECOND });
      await app.checks(1);
      expect(app.started.at(-1)).toEqual(['later']);
    });

    it('catches up after a week off, oldest first, while new items join the end', async () => {
      const app = watch([]);
      await app.check();
      app.items.push(...spread('away', 1_200, START + HOUR, 7 * DAY - 2 * HOUR));
      jest.setSystemTime(START + 7 * DAY);
      app.items.push(...spread('new', 30, START + 7 * DAY + 5 * SECOND, 15 * MINUTE));
      await app.checks(20);
      expect(app.started.flat()).toEqual(inOrder(app.items));
      expect(app.started[1]).toHaveLength(100);
    });

    it('starts nothing twice, and nothing from before it was switched on', async () => {
      const app = watch([
        ...spread('old', 300, START - 30 * DAY, 29 * DAY),
        ...spread('just', 5, START - 30 * SECOND, 25 * SECOND),
      ]);
      await app.check();
      await app.checks(3);
      expect(app.started.flat()).toEqual([]);
      app.items.push({ id: 'first', at: Date.now() + SECOND });
      await app.checks(3);
      expect(app.started.flat()).toEqual(['first']);
    });

    it('finds an item its app lists 40 seconds late, after newer ones', async () => {
      const app = watch([]);
      await app.check();
      app.items.push(
        { id: 'late', at: START + 30 * SECOND, shownAt: START + 70 * SECOND },
        { id: 'prompt', at: START + 50 * SECOND },
      );
      await app.checks(2);
      expect(app.started).toEqual([[], ['prompt'], ['late']]);
    });

    it.each([3 * MINUTE, LATE])(
      'finds an item its app lists %d ms late in an account where nothing else happens',
      async (late) => {
        const app = watch([]);
        await app.check();
        const at = START + 30 * SECOND;
        app.items.push({ id: 'prompt', at }, { id: 'late', at, shownAt: at + late });
        await app.checks(12);
        expect(app.started.flat()).toEqual(['prompt', 'late']);
      },
    );

    it('goes on from the memory an earlier version left, and saves its place so that one can go on from it', async () => {
      const old = spread('old', 400, START - 30 * DAY, 29 * DAY);
      const imported = spread('import', 1_500, START - HOUR, 900);
      const known = imported.slice(0, already);
      const at = Math.floor((known.at(-1)?.at ?? 0) / unit);
      const store = new MemoryStore();
      await store.set('cursor', at);
      await store.set('lastPolledAt', new Date(START - MINUTE).toISOString());
      await store.set(
        'seen',
        known.map((item) => item.id),
      );
      const app = watch([...old, ...imported], store);
      await app.checks(20);
      expect(app.started.flat().sort()).toEqual(imported.slice(already).map((item) => item.id));

      const cursor = (await store.get<number>('cursor')) ?? 0;
      expect(cursor).toBeGreaterThanOrEqual(at);
      expect(cursor * unit).toBeLessThanOrEqual(START);
    });

    it('reads the end of a burst again only for as long as an item of it can still be listed late', async () => {
      const app = watch([]);
      await app.check();
      app.items.push(...spread('burst', 200, START + 5 * SECOND, 40 * SECOND));
      const end = START + 50 * SECOND;
      app.items.push(...spread('end', 250, end, 1));
      await app.checks(4);
      app.items.push({ id: 'last', at: Date.now() + 10 * SECOND });
      app.items.push({ id: 'late', at: Date.now() + 10 * SECOND, shownAt: Date.now() + 65 * SECOND });
      for (const wait of [20, 40, 20]) {
        jest.setSystemTime(Date.now() + wait * SECOND);
        await app.check();
      }
      expect(app.started.flat().sort()).toEqual(inOrder(app.items).sort());

      app.items.push(...spread('more', 250, Date.now() + SECOND, 1));
      await app.checks(4 + LATE / MINUTE);
      const asked = app.transport.requests.length;
      await app.checks(10);
      expect(app.transport.requests.length - asked).toBe(10 * quiet);
      app.items.push({ id: 'next', at: Date.now() + SECOND });
      await app.checks(1);
      expect(app.started.at(-1)).toEqual(['next']);
    });

    it('finds an item its app lists late in the middle of a burst', async () => {
      const app = watch([]);
      await app.check();
      app.items.push(...spread('burst', 250, START + 5 * SECOND, 50 * SECOND));
      app.items.push({ id: 'late', at: START + 10 * SECOND, shownAt: START + 65 * SECOND });
      await app.checks(4);
      expect(app.started.flat().sort()).toEqual(inOrder(app.items).sort());
    });

    it('starts nothing twice when the update comes while an earlier version is part of the way through a long import', async () => {
      const imported = spread('import', 5_000, START - HOUR, 5 * MINUTE);
      const done = imported.slice(0, 3_000);
      const store = new MemoryStore();
      await store.set('cursor', Math.floor((done.at(-1)?.at ?? 0) / unit));
      await store.set('lastPolledAt', new Date(START - MINUTE).toISOString());
      // What 0.4.2 is sure to know: the items its last check read, back to `earlierLag` before its place.
      const place = Math.floor((done.at(-1)?.at ?? 0) / unit) * unit;
      const remembered = done.filter((item) => item.at >= place - earlierLag);
      await store.set('seen', remembered.map((item) => item.id).reverse());
      const app = watch(imported, store);
      await app.checks(25);
      expect(app.started.flat().sort()).toEqual(imported.slice(3_000).map((item) => item.id));
    });

    it('starts nothing from before it was switched on when the update comes weeks later', async () => {
      const store = new MemoryStore();
      await store.set('cursor', START / unit);
      await store.set('lastPolledAt', new Date(START + 14 * DAY).toISOString());
      const app = watch([{ id: 'before', at: START - earlierLag - 1 }], store);
      jest.setSystemTime(START + 14 * DAY);
      await app.checks(2);
      expect(app.started.flat()).toEqual([]);
    });

    it('starts from a place an earlier version can go on from', async () => {
      const store = new MemoryStore();
      jest.setSystemTime(START + 376);
      await watch([], store).check();
      expect(await store.get('cursor')).toBe(Math.floor((START + 376) / unit));
    });

    it('asks for smaller pages when an answer is too large to read', async () => {
      const app = watch([]);
      await app.check();
      app.items.push(...spread('large', 150, START + 5 * SECOND, 40 * SECOND));
      app.limitPagesTo(20);
      await app.checks(3);
      expect(app.started.flat()).toEqual(inOrder(app.items));
    });

    it('reads on with pages of one item, however many it knows already', async () => {
      const app = watch([]);
      await app.check();
      app.items.push(...spread('known', 150, START + 5 * SECOND, 40 * SECOND));
      await app.checks(2);
      app.items.push(...spread('large', 5, Date.now() + SECOND, 10 * SECOND));
      app.limitPagesTo(1);
      await app.checks(1);
      expect(app.started.flat()).toEqual(inOrder(app.items));
    });

    it('names the item before the one that is too large by itself', async () => {
      const app = watch([]);
      await app.check();
      app.items.push({ id: 'small', at: START + 5 * SECOND });
      await app.checks(1);
      app.items.push({ id: 'huge', at: START + 70 * SECOND });
      app.limitPagesTo(1);
      const { transport } = app;
      const send = transport.send.bind(transport);
      transport.send = async (request) => {
        const response = await send(request);
        if (JSON.stringify(response.data).includes('huge')) throw answerTooLarge('http_error', 'too large');
        return response;
      };
      await expect(app.checks(1)).rejects.toThrow(
        "One item is too large for a trigger to read, and it can't get past it. It comes right after small.",
      );
    });
  },
);
