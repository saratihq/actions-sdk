import type { NormalizedResponse } from '../../core/http/types';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { MemoryStore } from '../../testing/memory-store';
import { type NotionPageEvent, newPage } from './new-page.polling';

const PROPS = { databaseId: '2f26ee68-df30-4251-aad4-8ddc420cba3d' };

/** A Notion database-query response, in the public `list` of `page` objects shape. */
const QUERY_RESPONSE: NormalizedResponse = {
  status: 200,
  headers: {},
  data: {
    object: 'list',
    results: [
      {
        object: 'page',
        id: '59833787-2cf9-4fdf-8782-e53db20768a5',
        created_time: '2026-07-20T19:05:00.000Z',
        last_edited_time: '2026-07-20T19:10:00.000Z',
        url: 'https://www.notion.so/Ada-Lovelace-59833787',
        properties: { Name: { id: 'title', type: 'title', title: [{ plain_text: 'Ada Lovelace' }] } },
      },
    ],
    next_cursor: null,
    has_more: false,
  },
};

/** A store as an earlier poll left it, before the items below were created. */
async function primedStore(): Promise<MemoryStore> {
  const store = new MemoryStore();
  await store.set('lastPolledAt', '2026-07-20T00:00:00.000Z');
  return store;
}

describe('notion.new_page polling trigger', () => {
  it('the first poll only remembers what is there now: it starts nothing and reads no history', async () => {
    const transport = new FakeTransport(() => ({
      status: 200,
      headers: {},
      data: { results: [{ id: 'p1', created_time: new Date().toISOString() }], has_more: false },
    }));
    const store = new MemoryStore();
    const before = Date.now();
    const { events } = await newPage.runPoll({ auth: stubAuth(transport), props: PROPS, store });

    expect(events).toEqual([]);
    expect(transport.requests).toHaveLength(1);
    const { filter } = transport.requests[0]?.body as { filter: { created_time: { on_or_after: string } } };
    expect(Date.parse(filter.created_time.on_or_after)).toBeGreaterThanOrEqual(before - 120_000);
    expect(store.snapshot().seen).toEqual(['p1']);
  });

  it('after the baseline, queries the database by created_time and normalises pages', async () => {
    const store = await primedStore();
    const transport = new FakeTransport(() => QUERY_RESPONSE);
    const result = await newPage.runPoll({ auth: stubAuth(transport), props: PROPS, store });

    expect(result.events).toEqual<NotionPageEvent[]>([
      {
        id: '59833787-2cf9-4fdf-8782-e53db20768a5',
        url: 'https://www.notion.so/Ada-Lovelace-59833787',
        createdTime: '2026-07-20T19:05:00.000Z',
        lastEditedTime: '2026-07-20T19:10:00.000Z',
        properties: { Name: { id: 'title', type: 'title', title: [{ plain_text: 'Ada Lovelace' }] } },
        databaseId: '2f26ee68-df30-4251-aad4-8ddc420cba3d',
      },
    ]);

    const sent = transport.requests[0];
    expect(sent?.method).toBe('POST');
    expect(sent?.url).toBe('https://api.notion.com/v1/databases/2f26ee68-df30-4251-aad4-8ddc420cba3d/query');
    const body = sent?.body as {
      filter: { timestamp: string; created_time: { on_or_after: string } };
      sorts: Array<{ timestamp: string; direction: string }>;
    };
    expect(body.filter).toEqual({
      timestamp: 'created_time',
      created_time: { on_or_after: expect.any(String) },
    });
    expect(body.sorts).toEqual([{ timestamp: 'created_time', direction: 'ascending' }]);
  });

  it('dedupes by page id — a page already emitted never fires twice', async () => {
    const store = await primedStore();
    const first = await newPage.runPoll({
      auth: stubAuth(new FakeTransport(() => QUERY_RESPONSE)),
      props: PROPS,
      store,
    });
    const second = await newPage.runPoll({
      auth: stubAuth(new FakeTransport(() => QUERY_RESPONSE)),
      props: PROPS,
      store,
    });
    expect(first.events.map((e) => e.id)).toEqual(['59833787-2cf9-4fdf-8782-e53db20768a5']);
    expect(second.events).toEqual([]);
  });
});
