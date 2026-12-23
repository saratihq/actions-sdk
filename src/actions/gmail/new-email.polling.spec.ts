import type { NormalizedRequest, NormalizedResponse } from '../../core/http/types';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { MemoryStore } from '../../testing/memory-store';
import { newEmail } from './new-email.polling';

/** Real users.messages.list response — refs carry only id + threadId (Gmail API v1). */
const LIST_PAGE = {
  messages: [
    { id: '18f1a2b3c4d5e6f7', threadId: '18f1a2b3c4d5e6f7' },
    { id: '18f0999888777666', threadId: '18f0999888777666' },
  ],
  resultSizeEstimate: 2,
};

/** Real users.messages.get (format=metadata) response — snippet + payload.headers. */
const METADATA: Record<string, unknown> = {
  '18f1a2b3c4d5e6f7': {
    id: '18f1a2b3c4d5e6f7',
    threadId: '18f1a2b3c4d5e6f7',
    labelIds: ['INBOX', 'UNREAD'],
    snippet: 'Glad to have you aboard…',
    internalDate: '1784412011000',
    payload: {
      headers: [
        { name: 'From', value: 'Jane Doe <jane@example.com>' },
        { name: 'Subject', value: 'Welcome to the team' },
        { name: 'Date', value: 'Mon, 20 Jul 2026 11:20:11 -0700' },
      ],
    },
  },
  '18f0999888777666': {
    id: '18f0999888777666',
    threadId: '18f0999888777666',
    labelIds: ['INBOX'],
    snippet: 'Reminder about tomorrow…',
    internalDate: '1784410000000',
    payload: {
      headers: [
        { name: 'From', value: 'ops@example.com' },
        { name: 'Subject', value: 'Standup moved' },
        { name: 'Date', value: 'Mon, 20 Jul 2026 10:46:40 -0700' },
      ],
    },
  },
};

/** A transport that answers the list call, then each metadata get by message id. */
function gmailTransport(): FakeTransport {
  return new FakeTransport((request: NormalizedRequest): NormalizedResponse => {
    const url = request.url;
    if (/\/messages\?/.test(url) || /\/messages$/.test(url.split('?')[0]!)) {
      // The list endpoint is `/messages` (possibly with a query); a get is `/messages/{id}`.
      if (!/\/messages\/[^/?]+/.test(url)) return { status: 200, headers: {}, data: LIST_PAGE };
    }
    const match = /\/messages\/([^/?]+)/.exec(url);
    const id = match ? decodeURIComponent(match[1]!) : '';
    return { status: 200, headers: {}, data: METADATA[id] ?? {} };
  });
}

/** A store already primed with a watermark, so `poll` runs its normal (bounded) read. */
async function primedStore(): Promise<MemoryStore> {
  const store = new MemoryStore();
  await store.set('lastPolledAt', '2026-07-20T00:00:00.000Z');
  return store;
}

describe('gmail.new_email polling trigger', () => {
  it('the first poll only remembers what is there now: it starts nothing and reads no history', async () => {
    const transport = gmailTransport();
    const store = new MemoryStore();
    const before = Math.floor(Date.now() / 1000);
    const { events } = await newEmail.runPoll({ auth: stubAuth(transport), props: {}, store });

    expect(events).toEqual([]);
    // One list call, from two minutes ago on, and no message is opened.
    expect(transport.requests).toHaveLength(1);
    const after = /after:(\d+)/.exec(decodeURIComponent(transport.requests[0]!.url))?.[1];
    expect(Number(after)).toBeGreaterThanOrEqual(before - 120);
    expect(store.snapshot().seen).toEqual(['18f1a2b3c4d5e6f7', '18f0999888777666']);

    const next = await newEmail.runPoll({ auth: stubAuth(gmailTransport()), props: {}, store });
    expect(next.events).toEqual([]);
  });

  it('lists then fetches metadata, transforming real payloads into normalised events', async () => {
    const { events } = await newEmail.runPoll({
      auth: stubAuth(gmailTransport()),
      props: {},
      store: await primedStore(),
    });

    expect(events).toHaveLength(2);
    // Gmail lists the newest first; the older one starts first.
    expect(events[1]).toEqual({
      id: '18f1a2b3c4d5e6f7',
      threadId: '18f1a2b3c4d5e6f7',
      subject: 'Welcome to the team',
      from: 'Jane Doe <jane@example.com>',
      date: 'Mon, 20 Jul 2026 11:20:11 -0700',
      snippet: 'Glad to have you aboard…',
      internalDate: '1784412011000',
      labelIds: ['INBOX', 'UNREAD'],
    });
    expect(events[0]!.subject).toBe('Standup moved');
  });

  it('defaults the query to in:inbox and requests only header metadata', async () => {
    const transport = gmailTransport();
    await newEmail.runPoll({ auth: stubAuth(transport), props: {}, store: await primedStore() });

    const listUrl = transport.requests[0]!.url;
    expect(listUrl).toContain('https://gmail.googleapis.com/gmail/v1/users/me/messages');
    expect(decodeURIComponent(listUrl)).toContain('q=in:inbox');

    const getUrl = transport.requests[1]!.url;
    expect(getUrl).toContain('format=metadata');
    expect(getUrl).toContain('metadataHeaders=Subject');
    expect(getUrl).toContain('metadataHeaders=From');
  });

  it.each([
    { name: 'the whole of a label', props: { label: 'Label_7' }, q: '' },
    {
      name: 'a label under the search given with it',
      props: { label: 'Label_7', query: 'is:unread' },
      q: 'is:unread',
    },
    { name: 'sent mail when that is the label', props: { label: 'SENT' }, q: '' },
    { name: 'the inbox when that is the label', props: { label: 'INBOX' }, q: 'in:inbox' },
  ])('watches $name', async ({ props, q }) => {
    const transport = gmailTransport();
    await newEmail.runPoll({ auth: stubAuth(transport), props, store: await primedStore() });
    const asked = new URL(transport.requests[0]!.url).searchParams;
    expect(asked.get('labelIds')).toBe(props.label);
    expect(asked.get('q')?.replace(/ ?after:\d+$/, '')).toBe(q);
    expect(asked.get('q')).toMatch(/after:\d+$/);
  });

  describe('with a label', () => {
    const LABEL = 'Label_7';
    const mail = (id: string, labels: string[], from: string, to: string, more: object[] = []): unknown => ({
      id,
      labelIds: [LABEL, ...labels],
      payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: to }, ...more] },
    });
    const ME = 'Jane Doe <Jane@example.com>';
    const MAILS = [
      mail('received', ['UNREAD'], 'ops@example.com', ME),
      mail('to-others', ['SENT'], ME, 'Sam <sam@example.com>, "jane@example.com.au" <x@example.com.au>'),
      mail('to-myself-in-the-inbox', ['SENT', 'INBOX'], ME, 'alias@example.org'),
      mail('to-myself-past-the-inbox', ['SENT'], ME, 'sam@example.com, <jane@example.com>'),
      mail('copy-to-myself', ['SENT'], ME, 'sam@example.com', [{ name: 'Cc', value: 'jane@example.com' }]),
      mail('blind-copy-to-myself', ['SENT'], ME, 'sam@example.com', [
        { name: 'Bcc', value: 'jane@example.com' },
      ]),
      mail('no-headers', ['SENT'], '', ''),
    ] as { id: string; payload: { headers: { name: string; value: string }[] } }[];
    const started = async (props: { label?: string; query?: string }): Promise<string[]> => {
      const transport = new FakeTransport(({ url }): NormalizedResponse => {
        const id = /\/messages\/([^/?]+)/.exec(url)?.[1];
        if (!id) return { status: 200, headers: {}, data: { messages: [...MAILS].reverse() } };
        const asked = new URL(url).searchParams.getAll('metadataHeaders');
        const { payload, ...rest } = MAILS.find((m) => m.id === id)!;
        const headers = payload.headers.filter(({ name }) => asked.includes(name));
        return { status: 200, headers: {}, data: { ...rest, payload: { headers } } };
      });
      const store = await primedStore();
      const { events } = await newEmail.runPoll({ auth: stubAuth(transport), props, store });
      const opened = transport.requests.length;
      expect((await newEmail.runPoll({ auth: stubAuth(transport), props, store })).events).toEqual([]);
      // What starts nothing isn't opened a second time either.
      expect(transport.requests).toHaveLength(opened + 1);
      return events.map(({ id }) => id);
    };

    it('starts for all its mail, what you sent yourself too, but not for what you sent to others', async () => {
      expect(await started({ label: LABEL })).toEqual([
        'received',
        'to-myself-in-the-inbox',
        'to-myself-past-the-inbox',
        'copy-to-myself',
        'blind-copy-to-myself',
      ]);
    });

    it.each([
      { name: 'a search decides itself', props: { label: LABEL, query: 'has:attachment' } },
      { name: 'Sent as the label means sent mail', props: { label: 'SENT' } },
      { name: 'the inbox holds what it holds', props: {} },
    ])('leaves nothing out where $name', async ({ props }) => {
      expect(await started(props)).toEqual(MAILS.map(({ id }) => id));
    });
  });

  it('honours a custom query prop', async () => {
    const transport = gmailTransport();
    await newEmail.runPoll({
      auth: stubAuth(transport),
      props: { query: 'is:unread from:boss' },
      store: await primedStore(),
    });
    const q = decodeURIComponent(transport.requests[0]!.url).replace(/\+/g, ' ');
    expect(q).toContain('q=is:unread from:boss');
  });

  it('bounds the second poll with after: and pages the whole window (a burst is not truncated)', async () => {
    const store = new MemoryStore();
    // First (seed) poll establishes the watermark so the next poll bounds by `after:`.
    await newEmail.runPoll({ auth: stubAuth(gmailTransport()), props: {}, store });

    const meta = (id: string): Record<string, unknown> => ({
      id,
      threadId: id,
      labelIds: ['INBOX'],
      snippet: id,
      internalDate: '1',
      payload: { headers: [] },
    });
    // A burst of 3 new messages spread across TWO list pages.
    const burst = new FakeTransport((request: NormalizedRequest): NormalizedResponse => {
      const url = request.url;
      const get = /\/messages\/([^/?]+)/.exec(url);
      if (get) return { status: 200, headers: {}, data: meta(decodeURIComponent(get[1]!)) };
      if (/pageToken=P2/.test(url)) {
        return { status: 200, headers: {}, data: { messages: [{ id: 'b3' }] } };
      }
      return {
        status: 200,
        headers: {},
        data: { messages: [{ id: 'b1' }, { id: 'b2' }], nextPageToken: 'P2' },
      };
    });

    const second = await newEmail.runPoll({ auth: stubAuth(burst), props: {}, store });
    expect(second.events.map((e) => e.id)).toEqual(['b3', 'b2', 'b1']);
    expect(decodeURIComponent(burst.requests[0]!.url)).toContain('after:');
    const listCalls = burst.requests.filter((r) => !/\/messages\//.test(r.url));
    expect(listCalls).toHaveLength(2);
  });

  it('dedupes by message id and skips re-fetching seen ids on the next poll', async () => {
    const store = await primedStore();
    const first = await newEmail.runPoll({ auth: stubAuth(gmailTransport()), props: {}, store });
    expect(first.events.map((e) => e.id)).toEqual(['18f0999888777666', '18f1a2b3c4d5e6f7']);

    const secondTransport = gmailTransport();
    const second = await newEmail.runPoll({ auth: stubAuth(secondTransport), props: {}, store });
    expect(second.events).toEqual([]);
    // One list call, and NO metadata gets — both ids were already seen.
    expect(secondTransport.requests).toHaveLength(1);
  });
});
