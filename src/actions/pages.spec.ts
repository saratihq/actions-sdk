import { STEP_OUTPUT_ENV } from '../core/limits';
import type { JsonValue } from '../core/http/types';
import type { PollInput, PollResult } from '../core/trigger';
import { FakeTransport, stubAuth } from '../testing/fakes';
import { withEnv } from '../testing/loopback-server';
import { MemoryStore } from '../testing/memory-store';
import { newRecord } from './airtable';
import { newTask as newAsanaTask } from './asana';
import { newEvent } from './calendar';
import { newFile } from './drive';
import { listFolder } from './dropbox';
import { listIssues as listGithubIssues } from './github';
import { newEmail } from './gmail';
import { searchContacts } from './hubspot';
import { listIssues } from './linear';
import { newSubscriber } from './mailchimp';
import { queryDatabase } from './notion';
import { newChannel } from './slack';
import { newTask as newTodoistTask } from './todoist';
import { newRecording } from './zoom';

describe('actions with a page loop of their own', () => {
  it.each([
    [
      'notion',
      { execute: queryDatabase.execute.bind(queryDatabase), props: { databaseId: 'd', limit: 500 } },
      (results: JsonValue[]): JsonValue => ({ results, has_more: true, next_cursor: 'n' }),
    ],
    [
      'hubspot',
      { execute: searchContacts.execute.bind(searchContacts), props: { query: 'q', limit: 500 } },
      (results: JsonValue[]): JsonValue => ({ results, total: 900, paging: { next: { after: 'n' } } }),
    ],
    [
      'linear',
      { execute: listIssues.execute.bind(listIssues), props: { limit: 500 } },
      (nodes: JsonValue[]): JsonValue => ({
        data: { issues: { nodes, pageInfo: { hasNextPage: true, endCursor: 'n' } } },
      }),
    ],
    [
      'dropbox',
      { execute: listFolder.execute.bind(listFolder), props: { path: '', limit: 500 } },
      (entries: JsonValue[]): JsonValue => ({ entries, has_more: true, cursor: 'n' }),
    ],
  ])('refuses pages that together hold more than one answer may: %s', async (_app, action, page) => {
    // A step may return 1,000 bytes here, so all pages together may hold 4,000.
    const transport = new FakeTransport(() => ({
      status: 200,
      headers: {},
      data: page([{ id: 'x'.repeat(989) }]),
    }));
    await withEnv({ [STEP_OUTPUT_ENV]: '1000' }, () =>
      expect(action.execute({ auth: stubAuth(transport), props: action.props })).rejects.toMatchObject({
        code: 'pagination_limit',
        retryable: false,
        detail: { code: 'answer_too_large' },
      }),
    );
    expect(transport.requests).toHaveLength(5);
  });
});

describe('github issues, with pull requests among them', () => {
  /** Pages of `rows`, `pages` of them, read where one step may return 1,000 bytes and its pages together may hold 4,000. */
  const listed = (rows: JsonValue[], pages: number, limit: number) => {
    const linkTo = (page: number): Record<string, string> =>
      page < pages ? { link: `<https://api.github.com/issues?page=${page + 1}>; rel="next"` } : {};
    const transport = new FakeTransport((_request, page) => ({
      status: 200,
      headers: linkTo(page + 1),
      data: rows,
    }));
    const result = withEnv({ [STEP_OUTPUT_ENV]: '1000' }, () =>
      listGithubIssues.execute({ auth: stubAuth(transport), props: { owner: 'o', repo: 'r', limit } }),
    );
    return { result, transport };
  };
  const issue = { id: 1, title: 'Broken link' };
  const pullRequest = { id: 2, title: 'Fix it', body: 'x'.repeat(900), pull_request: { url: 'u' } };

  it('gives the issues, however much text the pull requests hold', async () => {
    const { result } = listed([pullRequest, issue, pullRequest], 6, 100);
    await expect(result).resolves.toEqual({ issues: Array(6).fill(issue), count: 6 });
  });

  it('stops after as many rows as before where all are pull requests', async () => {
    const { result, transport } = listed([pullRequest, pullRequest], 60, 5);
    await expect(result).resolves.toEqual({ issues: [], count: 0 });
    expect(transport.requests).toHaveLength(5);
  });

  it('still refuses issues that hold more than one answer may', async () => {
    const { result } = listed([{ ...issue, body: 'x'.repeat(900) }], 6, 100);
    await expect(result).rejects.toMatchObject({ code: 'pagination_limit' });
  });
});

describe('triggers that poll page by page', () => {
  const PAGES = 6;
  const row = { name: 'x'.repeat(900), createdTime: '2026-07-20T21:03:48.000Z', fields: {} };

  it.each<
    [
      string,
      { runPoll(input: PollInput): Promise<PollResult<unknown>> },
      Record<string, JsonValue>,
      string,
      (next: string) => JsonValue,
    ]
  >([
    ['airtable', newRecord, { baseId: 'b', tableId: 't' }, 'records', (offset) => ({ offset })],
    ['asana', newAsanaTask, { project: 'p' }, 'data', (offset) => ({ next_page: { offset } })],
    ['drive', newFile, {}, 'files', (nextPageToken) => ({ nextPageToken })],
    [
      'slack',
      newChannel,
      {},
      'channels',
      (next_cursor) => ({ ok: true, response_metadata: { next_cursor } }),
    ],
    ['todoist', newTodoistTask, {}, 'results', (next_cursor) => ({ next_cursor })],
  ])(
    'gives every event of pages larger than one answer may be, and moves on: %s',
    async (_app, trigger, props, list, next) => {
      // One answer may hold 4,000 bytes here, and these six pages hold more.
      const transport = new FakeTransport((_request, page) => ({
        status: 200,
        headers: {},
        data: {
          [list]: [{ ...row, id: `id${page}`, gid: `id${page}` }],
          ...(next(page < PAGES - 1 ? `page${page + 1}` : '') as Record<string, JsonValue>),
        },
      }));
      const store = new MemoryStore();
      await store.set('lastPolledAt', '2020-01-01T00:00:00.000Z');
      await store.set('known_channel_ids', []);
      await store.set('createdSince', 0);

      const poll = await withEnv({ [STEP_OUTPUT_ENV]: '1000' }, () =>
        trigger.runPoll({ auth: stubAuth(transport), props, store }),
      );

      expect(poll.events).toHaveLength(PAGES);
      expect(await store.get('lastPolledAt')).toBe(poll.polledAt);
    },
  );

  it.each<
    [string, number, { runPoll(input: PollInput): Promise<PollResult<unknown>> }, Record<string, JsonValue>]
  >([
    ['airtable', 250, newRecord, { baseId: 'b', tableId: 't' }],
    ['asana', 250, newAsanaTask, { project: 'p' }],
    ['calendar', 400, newEvent, { calendarId: 'c' }],
    ['gmail', 200, newEmail, {}],
    ['mailchimp', 100, newSubscriber, { serverPrefix: 'us6', listId: 'l' }],
    ['zoom', 100, newRecording, {}],
  ])('goes on from now when an app lists more than a check reads: %s', async (...args) => {
    const [, most, trigger, props] = args;
    const item = {
      ...{
        id: 'one',
        gid: 'one',
        uuid: 'one',
        name: 'One',
        fields: {},
        timestamp_opt: '2026-07-20T21:03:48Z',
      },
      ...{ createdTime: '2026-07-20T21:03:48.000Z', internalDate: '1784412011000' },
    };
    const meeting = { uuid: 'one', id: 1, recording_files: [{ id: 'f', status: 'completed' }] };
    // Every page names another one.
    const transport = new FakeTransport((_request, page) => ({
      status: 200,
      headers: {},
      data: {
        ...item,
        ...{ records: [item], data: [item], items: [item], messages: [item], members: [item] },
        ...{ meetings: [meeting], total_items: 1_000_000 },
        ...{ offset: `p${page}`, nextPageToken: `p${page}`, next_page_token: `p${page}` },
        next_page: { offset: `p${page}` },
      },
    }));
    const store = new MemoryStore();
    await store.set('lastPolledAt', '2020-01-01T00:00:00.000Z');
    await store.set('createdSince', 0);

    const poll = await trigger.runPoll({ auth: stubAuth(transport), props, store });
    expect(poll).toMatchObject({ more: false, leftOutAfter: most });
    expect(poll.events).toHaveLength(1);
    expect(await store.get('lastPolledAt')).toBe(poll.polledAt);
    expect(Date.parse(poll.polledAt)).toBeGreaterThan(Date.now() - 60_000);
  });
});
