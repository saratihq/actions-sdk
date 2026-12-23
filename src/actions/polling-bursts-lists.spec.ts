import type { AuthHandle } from '../core/auth';
import type { NormalizedRequest, NormalizedResponse } from '../core/http/types';
import { answerTooLarge } from '../core/limits';
import type { PollResult, TriggerStore } from '../core/trigger';
import { FakeTransport, stubAuth } from '../testing/fakes';
import { MemoryStore } from '../testing/memory-store';
import { newRecord } from './airtable/new-record.polling';
import { newTask } from './asana/new-task.polling';
import { newEvent } from './calendar/new-event.polling';
import { newFile as newDriveFile } from './drive/new-file.polling';
import { newFile as newDropboxFile } from './dropbox/new-file.polling';
import { newEmail as newGmail } from './gmail/new-email.polling';
import { newIssue } from './jira/new-issue.polling';
import { newSubscriber } from './mailchimp/new-subscriber.polling';
import { newPage } from './notion/new-page.polling';
import { newEmail as newOutlookEmail } from './outlook/new-email.polling';
import { newTicket } from './zendesk/new-ticket.polling';
import { newRecording } from './zoom/new-recording.polling';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-12-01T09:00:20.000Z');

interface Item {
  id: string;
  at: number;
  /** When the app's list first shows it; its creation unless said otherwise. */
  shownAt?: number;
}

type Answer = (items: Item[], request: NormalizedRequest) => NormalizedResponse;

const ok = (data: unknown): NormalizedResponse => ({ status: 200, headers: {}, data });
const refused = (message: string): NormalizedResponse => ({ status: 400, headers: {}, data: { message } });
const iso = (at: number): string => new Date(at).toISOString();
const toThe = (unit: number, at: number): number => Math.floor(at / unit) * unit;
const param = (request: NormalizedRequest, name: string): string =>
  new URL(request.url).searchParams.get(name) ?? '';

const listed = (items: Item[]): Item[] => items.filter((item) => (item.shownAt ?? item.at) <= Date.now());
const oldestFirst = (items: Item[]): Item[] => listed(items).sort((a, b) => a.at - b.at);

/** One page of `hits` from `token`, a position, and the token of the next one. */
function page(hits: Item[], token: string, size: number): { hits: Item[]; next?: string } {
  const from = Number(token || 0);
  const next = from + size;
  return { hits: hits.slice(from, next), ...(next < hits.length ? { next: String(next) } : {}) };
}

const jira: Answer = (items, request) => {
  if (request.url.endsWith('/oauth/token/accessible-resources')) {
    return ok([{ id: 'c1', url: 'https://acme.atlassian.net', name: 'acme', scopes: [] }]);
  }
  const query = /^created >= "-(\d+)m" ORDER BY created ASC$/.exec(param(request, 'jql'));
  if (!query) return refused(`this stand-in can't read ${param(request, 'jql')}`);
  const since = Date.now() - Number(query[1]) * MINUTE;
  const found = page(
    oldestFirst(items).filter((item) => item.at >= since),
    param(request, 'nextPageToken'),
    Math.min(100, Number(param(request, 'maxResults'))),
  );
  return ok({
    issues: found.hits.map((item) => ({
      id: item.id,
      key: 'A-1',
      fields: { created: iso(item.at).replace('Z', '+0000') },
    })),
    ...(found.next ? { nextPageToken: found.next } : { isLast: true }),
  });
};

const drive: Answer = (items, request) => {
  const since = /createdTime >= '([^']+)'/.exec(param(request, 'q'))?.[1];
  if (!since || param(request, 'orderBy') !== 'createdTime') return refused('not oldest first');
  const found = page(
    oldestFirst(items).filter((item) => item.at >= Date.parse(since)),
    param(request, 'pageToken'),
    Number(param(request, 'pageSize')),
  );
  return ok({
    files: found.hits.map((item) => ({ id: item.id, name: item.id, createdTime: iso(item.at) })),
    ...(found.next ? { nextPageToken: found.next } : {}),
  });
};

/** Notion knows a page's creation to the minute. */
const notion: Answer = (items, request) => {
  const body = request.body as {
    filter: { created_time: { on_or_after?: string } };
    sorts: { direction: string }[];
    page_size: number;
    start_cursor?: string;
  };
  const since = body.filter.created_time.on_or_after;
  if (!since || body.sorts[0]?.direction !== 'ascending') return refused('not oldest first');
  const found = page(
    oldestFirst(items).filter((item) => toThe(MINUTE, item.at) >= Date.parse(since)),
    body.start_cursor ?? '',
    body.page_size,
  );
  return ok({
    results: found.hits.map((item) => ({ id: item.id, created_time: iso(toThe(MINUTE, item.at)) })),
    has_more: found.next !== undefined,
    next_cursor: found.next ?? null,
  });
};

const outlook: Answer = (items, request) => {
  const since = /^receivedDateTime ge (\S+)$/.exec(param(request, '$filter'))?.[1];
  if (!since || param(request, '$orderby') !== 'receivedDateTime asc') return refused('not oldest first');
  const found = page(
    oldestFirst(items).filter((item) => toThe(SECOND, item.at) >= Date.parse(since)),
    param(request, '$skip'),
    Number(param(request, '$top')),
  );
  const next = new URL(request.url);
  next.searchParams.set('$skip', found.next ?? '');
  return ok({
    value: found.hits.map((item) => ({
      id: item.id,
      receivedDateTime: iso(toThe(SECOND, item.at)).replace('.000', ''),
    })),
    ...(found.next ? { '@odata.nextLink': next.toString() } : {}),
  });
};

/** Airtable gives the records in the order of the table, which says nothing about their age. */
const airtable: Answer = (items, request) => {
  const since = /DATETIME_PARSE\('([^']+)'/.exec(param(request, 'filterByFormula'))?.[1] ?? '';
  const backwards = (id: string): string => [...id].reverse().join('');
  const found = page(
    listed(items)
      .filter((item) => item.at > Date.parse(`${since.replace(' ', 'T')}Z`))
      .sort((a, b) => backwards(a.id).localeCompare(backwards(b.id))),
    param(request, 'offset'),
    Number(param(request, 'pageSize')),
  );
  return ok({
    records: found.hits.map((item) => ({ id: item.id, createdTime: iso(item.at), fields: {} })),
    ...(found.next ? { offset: found.next } : {}),
  });
};

const mailchimp: Answer = (items, request) => {
  const since = Date.parse(param(request, 'since_timestamp_opt'));
  const hits = oldestFirst(items).filter((item) => item.at > since);
  if (param(request, 'sort_dir') === 'DESC') hits.reverse();
  const found = page(hits, param(request, 'offset'), Number(param(request, 'count')));
  return ok({
    members: found.hits.map((item) => ({ id: item.id, status: 'subscribed', timestamp_opt: iso(item.at) })),
    total_items: hits.length,
  });
};

const calendar: Answer = (items, request) => {
  const since = Date.parse(param(request, 'updatedMin'));
  const found = page(
    oldestFirst(items).filter((item) => item.at >= since),
    param(request, 'pageToken'),
    Number(param(request, 'maxResults')),
  );
  return ok({
    items: found.hits.map((item) => ({ id: item.id, created: iso(item.at), updated: iso(item.at) })),
    ...(found.next ? { nextPageToken: found.next } : {}),
  });
};

/** Gmail lists ids only, the newest first. */
const gmail: Answer = (items, request) => {
  const one = /\/messages\/(.+)$/.exec(new URL(request.url).pathname)?.[1];
  if (one) {
    const item = items.find(({ id }) => id === one);
    return item
      ? ok({ id: one, internalDate: String(item.at), labelIds: ['INBOX'], snippet: one })
      : refused('no such message');
  }
  const after = Number(/after:(\d+)/.exec(param(request, 'q'))?.[1]);
  const hits = oldestFirst(items).filter((item) => item.at >= after * SECOND);
  const found = page(hits.reverse(), param(request, 'pageToken'), Number(param(request, 'maxResults')));
  return ok({
    messages: found.hits.map(({ id }) => ({ id })),
    ...(found.next ? { nextPageToken: found.next } : {}),
  });
};

/** What an app with a cursor of its own hands out: its items in the order it listed them. */
const stream = (items: Item[]): Item[] =>
  listed(items).sort((a, b) => (a.shownAt ?? a.at) - (b.shownAt ?? b.at));

const zendesk: Answer = (items, request) => {
  const all = stream(items);
  const start = param(request, 'start_time');
  const from = start
    ? all.filter((item) => item.at < Number(start) * SECOND).length
    : Number(param(request, 'cursor'));
  const next = Math.min(from + Number(param(request, 'per_page')), all.length);
  return ok({
    tickets: all.slice(from, next).map((item) => ({
      id: 1 + items.indexOf(item),
      subject: item.id,
      created_at: iso(toThe(SECOND, item.at)),
    })),
    after_cursor: String(next),
    end_of_stream: next === all.length,
  });
};

const dropbox: Answer = (items, request) => {
  const all = stream(items);
  if (request.url.endsWith('get_latest_cursor')) return ok({ cursor: String(all.length) });
  const from = Number((request.body as { cursor: string }).cursor);
  const next = Math.min(from + 500, all.length);
  return ok({
    entries: all.slice(from, next).map((item) => ({
      '.tag': 'file',
      id: item.id,
      name: item.id,
      rev: '1',
      server_modified: iso(toThe(SECOND, item.at)),
    })),
    cursor: String(next),
    has_more: next < all.length,
  });
};

const zoom: Answer = (items, request) => {
  const since = Date.parse(param(request, 'from'));
  const found = page(
    oldestFirst(items).filter((item) => item.at >= since),
    param(request, 'next_page_token'),
    Number(param(request, 'page_size')),
  );
  return ok({
    meetings: found.hits.map((item) => ({
      uuid: item.id,
      id: 1,
      topic: item.id,
      start_time: iso(item.at),
      recording_files: [{ id: 'f', status: 'completed' }],
    })),
    next_page_token: found.next ?? '',
  });
};

/** Asana lists a project's tasks in the order they stand in it, and can narrow them only by when they were last changed. */
const asana: Answer = (items, request) => {
  const since = param(request, 'modified_since');
  const found = page(
    listed(items)
      .filter((item) => !since || item.at >= Date.parse(since))
      .reverse(),
    param(request, 'offset'),
    Number(param(request, 'limit')),
  );
  return ok({
    data: found.hits.map((item) => ({ gid: item.id, created_at: iso(item.at) })),
    next_page: found.next ? { offset: found.next } : null,
  });
};

interface App {
  name: string;
  poll: (auth: AuthHandle, store: TriggerStore) => Promise<PollResult<unknown>>;
  answer: Answer;
  /** Which item an event is about. */
  idOf: (event: never) => string;
  /** How late it may list an item, if later than a minute. */
  late?: number;
  /** What versions up to 0.4.2 saved besides `seen` and `lastPolledAt`, after they had read `count` items. */
  saved?: (count: number) => Record<string, unknown>;
}

const byId = (event: { id: string }): string => event.id;

const APPS: App[] = [
  {
    name: 'asana.new_task',
    poll: (auth, store) => newTask.runPoll({ auth, store, props: { project: 'p1' } }),
    answer: asana,
    idOf: (event: { gid: string }) => event.gid,
  },
  {
    name: 'jira.new_issue',
    poll: (auth, store) =>
      newIssue.runPoll({ auth, store, props: { instanceUrl: 'https://acme.atlassian.net' } }),
    answer: jira,
    idOf: byId,
  },
  {
    name: 'drive.new_file',
    poll: (auth, store) => newDriveFile.runPoll({ auth, store, props: {} }),
    answer: drive,
    idOf: byId,
    late: 5 * MINUTE,
  },
  {
    name: 'notion.new_page',
    poll: (auth, store) => newPage.runPoll({ auth, store, props: { databaseId: 'd1' } }),
    answer: notion,
    idOf: byId,
    late: 5 * MINUTE,
  },
  {
    name: 'outlook.new_email',
    poll: (auth, store) => newOutlookEmail.runPoll({ auth, store, props: {} }),
    answer: outlook,
    idOf: byId,
    late: 5 * MINUTE,
  },
  {
    name: 'airtable.new_record',
    poll: (auth, store) => newRecord.runPoll({ auth, store, props: { baseId: 'b1', tableId: 't1' } }),
    answer: airtable,
    idOf: byId,
  },
  {
    name: 'mailchimp.new_subscriber',
    poll: (auth, store) =>
      newSubscriber.runPoll({ auth, store, props: { serverPrefix: 'us6', listId: 'l1' } }),
    answer: mailchimp,
    idOf: byId,
  },
  {
    name: 'calendar.new_event',
    poll: (auth, store) => newEvent.runPoll({ auth, store, props: { calendarId: 'primary' } }),
    answer: calendar,
    idOf: byId,
  },
  {
    name: 'gmail.new_email',
    poll: (auth, store) => newGmail.runPoll({ auth, store, props: {} }),
    answer: gmail,
    idOf: (event: { snippet: string }) => event.snippet,
    late: 5 * MINUTE,
  },
  {
    name: 'zendesk.new_ticket',
    poll: (auth, store) => newTicket.runPoll({ auth, store, props: { subdomain: 'acme' } }),
    answer: zendesk,
    idOf: (event: { subject: string }) => event.subject,
    saved: (count) => ({ cursor: String(count), startedAt: START / SECOND - 7_200 }),
  },
  {
    name: 'dropbox.new_file',
    poll: (auth, store) => newDropboxFile.runPoll({ auth, store, props: {} }),
    answer: dropbox,
    idOf: byId,
    saved: (count) => ({ deltaCursor: String(count) }),
  },
  {
    name: 'zoom.new_recording',
    poll: (auth, store) => newRecording.runPoll({ auth, store, props: {} }),
    answer: zoom,
    idOf: (event: { uuid: string }) => event.uuid,
  },
];

const spread = (name: string, count: number, from: number, over: number): Item[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${name}${String(i).padStart(5, '0')}`,
    at: from + Math.floor((i * over) / count),
  }));

const ids = (items: Item[]): string[] => items.map((item) => item.id);

describe.each(APPS)('$name — after a burst or a break', ({ poll, answer, idOf, late, saved }) => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START, doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'nextTick'] });
  });
  afterEach(() => jest.useRealTimers());

  function watch(items: Item[], store: TriggerStore = new MemoryStore()) {
    let mostPerPage = Infinity;
    const transport = new FakeTransport((request) => {
      const response = answer(items, request);
      const text = JSON.stringify(response.data);
      const listsItems = !/\/messages\/./.test(new URL(request.url).pathname);
      if (listsItems && items.filter(({ id }) => text.includes(id)).length > mostPerPage) {
        throw answerTooLarge('http_error', 'the app answered with more than 16 MB');
      }
      return response;
    });
    const limitPagesTo = (most: number): void => void (mostPerPage = most);
    const started: string[][] = [];
    const more: boolean[] = [];
    const check = async (): Promise<void> => {
      const result = await poll(stubAuth(transport, 'basic'), store);
      started.push(result.events.map((event) => idOf(event as never)));
      more.push(result.more);
    };
    const checks = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i += 1) {
        jest.setSystemTime(Date.now() + MINUTE);
        await check();
      }
    };
    return { items, transport, started, more, check, checks, limitPagesTo };
  }

  it('starts a run for every item of an import, 100 a check, and for what comes after it', async () => {
    const app = watch([]);
    await app.check();
    app.items.push(...spread('import', 1_250, START + 20 * SECOND, 900));
    await app.checks(14);
    expect(app.started.map((found) => found.length)).toEqual([0, ...Array<number>(12).fill(100), 50, 0]);
    expect(app.more).toEqual([false, ...Array<boolean>(12).fill(true), false, false]);
    expect(app.started.flat().sort()).toEqual(ids(app.items));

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
    expect(app.started.flat()).toEqual(ids(app.items));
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

  const whenLate = late ? it : it.skip;
  whenLate('finds an item its app lists minutes late, however the checks fall', async () => {
    for (let offset = 0; offset < MINUTE; offset += 7 * SECOND) {
      jest.setSystemTime(START);
      const app = watch([]);
      await app.checks(8);
      const at = Date.now() + offset;
      app.items.push({ id: 'prompt', at }, { id: 'late', at, shownAt: at + (late as number) });
      await app.checks(8);
      expect(app.started.flat()).toEqual(['prompt', 'late']);
    }
  });

  whenLate('starts nothing from before it was switched on when the update comes right after', async () => {
    const store = new MemoryStore();
    await store.set('lastPolledAt', iso(START - 20 * SECOND));
    // An earlier version looked two minutes back when it was switched on.
    await store.set('seen', ['seen']);
    const app = watch(
      [
        { id: 'before', at: START - 200 * SECOND },
        { id: 'seen', at: START - 100 * SECOND },
      ],
      store,
    );
    await app.checks(3);
    app.items.push({ id: 'after', at: Date.now() + SECOND });
    await app.checks(6);
    expect(app.started.flat()).toEqual(['after']);
  });

  it('finds an item its app lists late in the middle of a burst', async () => {
    const app = watch([]);
    await app.check();
    app.items.push(...spread('burst', 250, START + 5 * SECOND, 50 * SECOND));
    app.items.push({ id: 'late', at: START + 10 * SECOND, shownAt: START + 65 * SECOND });
    await app.checks(4);
    expect(app.started.flat().sort()).toEqual(ids(app.items).sort());
  });

  it('goes on from the memory of an earlier version, with nothing twice and nothing left out', async () => {
    const known = spread('known', 400, START - HOUR, HOUR - 90 * SECOND);
    const since = spread('since', 250, START - 50 * SECOND, 40 * SECOND);
    const store = new MemoryStore();
    await store.set('lastPolledAt', iso(START - MINUTE));
    await store.set('seen', ids(known).reverse());
    const app = watch([...known, ...since], store);
    for (const [key, value] of Object.entries(saved?.(known.length) ?? {})) await store.set(key, value);
    if (answer === zendesk)
      await store.set(
        'seen',
        known.map((_, index) => String(index + 1)),
      );
    if (answer === dropbox)
      await store.set(
        'seen',
        known.map((item) => `${item.id}:1`),
      );
    await app.checks(5);
    expect(app.started.map((found) => found.length)).toEqual([100, 100, 50, 0, 0]);
    expect(app.started.flat()).toEqual(ids(since));
  });

  // Dropbox's cursor carries its page size from the day the trigger was switched on.
  const inPages = answer === dropbox ? it.skip : it;
  inPages('asks for smaller pages when an answer is too large to read', async () => {
    const app = watch([]);
    await app.check();
    app.items.push(...spread('large', 150, START + 5 * SECOND, 40 * SECOND));
    app.limitPagesTo(20);
    await app.checks(3);
    expect(app.started.flat()).toEqual(ids(app.items));
  });

  inPages('says so when a single item is too large to read', async () => {
    const app = watch([]);
    await app.check();
    app.items.push({ id: 'huge', at: START + 5 * SECOND });
    app.limitPagesTo(0);
    await expect(app.checks(1)).rejects.toThrow(/^One item is too large for a trigger to read/);
    app.limitPagesTo(1);
    await app.checks(1);
    expect(app.started.flat()).toEqual(['huge']);
  });
});
