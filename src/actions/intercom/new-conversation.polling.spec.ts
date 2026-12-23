import type { NormalizedResponse } from '../../core/http/types';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { MemoryStore } from '../../testing/memory-store';
import { newConversation } from './new-conversation.polling';

/** A conversations-search response, in Intercom's public envelope shape. */
function searchResponse(): NormalizedResponse {
  return {
    status: 200,
    headers: {},
    data: {
      type: 'conversation.list',
      conversations: [
        {
          type: 'conversation',
          id: '1295',
          title: 'Question about pricing',
          created_at: 1663597223,
          updated_at: 1663597260,
          state: 'open',
          source: {
            type: 'email',
            subject: 'Question about pricing',
            body: '<p>Hi, I have a question…</p>',
            author: { type: 'contact', id: '274', name: 'John Smith', email: 'customer@example.com' },
          },
        },
      ],
      total_count: 1,
      pages: { type: 'pages', page: 1, per_page: 20, total_pages: 1 },
    },
  };
}

/** A store past its first poll, shortly before the conversation. */
async function primedStore(): Promise<MemoryStore> {
  const store = new MemoryStore();
  await store.set('lastPolledAt', '2022-09-19T14:20:00.000Z');
  await store.set('cursor', 1663597200);
  return store;
}

describe('intercom.new_conversation — polling', () => {
  it('self-baselines on the first poll: no events, watermark persisted in seconds', async () => {
    const transport = new FakeTransport(() => searchResponse());
    const store = new MemoryStore();

    const first = await newConversation.runPoll({ auth: stubAuth(transport), props: {}, store });

    expect(first.events).toEqual([]);
    const cursor = (await store.get<number>('cursor')) ?? 0;
    expect(Math.abs(cursor - Date.now() / 1000)).toBeLessThan(60);
  });

  it('POSTs a created_at query sorted ascending, with the pinned API version', async () => {
    const transport = new FakeTransport(() => searchResponse());
    const auth = stubAuth(transport);
    await newConversation.runPoll({ auth, props: {}, store: await primedStore() });

    const sent = transport.requests[0];
    expect(sent?.method).toBe('POST');
    expect(sent?.url).toBe('https://api.intercom.io/conversations/search');
    expect(sent?.headers['intercom-version']).toBe('2.11');
    const body = sent?.body as {
      query: { operator: string; value: Array<{ field: string; operator: string; value: string }> };
      sort: { field: string; order: string };
      pagination: { per_page: number };
    };
    // A second before the cursor, as unix seconds in a string; `=` covers the day itself where dates compare by day.
    expect(body.query).toEqual({
      operator: 'OR',
      value: [
        { field: 'created_at', operator: '=', value: '1663597199' },
        { field: 'created_at', operator: '>', value: '1663597199' },
      ],
    });
    // Monotonic pagination: ascending created_at, not the last_request_at DESC default.
    expect(body.sort).toEqual({ field: 'created_at', order: 'ascending' });
    expect(body.pagination.per_page).toBe(100);
  });

  it('transforms a real conversation payload into a normalised event', async () => {
    const transport = new FakeTransport(() => searchResponse());
    const auth = stubAuth(transport);
    const store = await primedStore();
    const result = await newConversation.runPoll({ auth, props: {}, store });

    expect(result.events).toEqual([
      {
        id: '1295',
        createdAt: 1663597223,
        updatedAt: 1663597260,
        state: 'open',
        title: 'Question about pricing',
        subject: 'Question about pricing',
        body: '<p>Hi, I have a question…</p>',
        authorType: 'contact',
        authorId: '274',
        authorName: 'John Smith',
        authorEmail: 'customer@example.com',
      },
    ]);
  });

  it('dedupes by conversation id across polls', async () => {
    const transport = new FakeTransport(() => searchResponse());
    const auth = stubAuth(transport);
    const store = await primedStore();

    const first = await newConversation.runPoll({ auth, props: {}, store });
    expect(first.events.map((e) => e.id)).toEqual(['1295']);

    const second = await newConversation.runPoll({ auth, props: {}, store });
    expect(second.events).toEqual([]);
  });
});
