import { FakeTransport, stubAuth } from '../testing/fakes';
import { MemoryStore } from '../testing/memory-store';
import { defineTrigger, type PollResult } from './trigger';
import { newItem as httpItem } from '../actions/http/new-item.polling';
import { newRow } from '../actions/sheets/new-row.polling';
import { newChannel } from '../actions/slack/new-channel.polling';
import { newTask } from '../actions/todoist/new-task.polling';

const ids = (name: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${name}${i}`);
const answer = (data: unknown) => stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data })));

type Checked = Promise<{ found: string[]; more: boolean }>;

const LISTS: { name: string; check: (list: string[], store: MemoryStore) => Checked }[] = [
  {
    name: 'http.new_item',
    async check(list, store) {
      const auth = answer(list.map((id) => ({ id })));
      const props = { url: 'https://api.example.com/items' };
      const { events, more } = await httpItem.runPoll({ auth, props, store });
      return { found: events.map((item) => (item as unknown as { id: string }).id), more };
    },
  },
  {
    name: 'sheets.new_row',
    async check(list, store) {
      const auth = answer({ values: [['Name'], ...list.map((id) => [id])] });
      const props = { spreadsheetId: 's', range: 'Sheet1' };
      const { events, more } = await newRow.runPoll({ auth, props, store });
      return { found: events.map((row) => row.cells[0] as string), more };
    },
  },
  {
    name: 'slack.new_channel',
    async check(list, store) {
      const channels = list.map((id) => ({ id, name: id, is_private: false, is_archived: false }));
      const auth = answer({ ok: true, channels, response_metadata: { next_cursor: '' } });
      const { events, more } = await newChannel.runPoll({ auth, props: {}, store });
      return { found: events.map((channel) => channel.id), more };
    },
  },
  {
    name: 'todoist.new_task',
    async check(list, store) {
      const auth = answer({ results: list.map((id) => ({ id, content: id })), next_cursor: null });
      const { events, more } = await newTask.runPoll({ auth, props: { project: 'p' }, store });
      return { found: events.map((task) => task.id), more };
    },
  },
];

describe.each(LISTS)('$name — many new items at once', ({ check }) => {
  it('starts 100 a check in the list’s order, says that more wait, and loses none', async () => {
    const store = new MemoryStore();
    const known = ids('known', 30);
    await check(known, store);
    const added = ids('new', 1_000);
    const list = [...known, ...added];
    const found: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const result = await check(list, store);
      expect(result.found).toHaveLength(100);
      expect(result.more).toBe(i < 10);
      found.push(...result.found);
    }
    expect(found).toEqual(added);
    expect(await check(list, store)).toEqual({ found: [], more: false });
  });

  it('starts the oldest first where the list puts new items on top, also when more come in between', async () => {
    const store = new MemoryStore();
    const known = ids('known', 30);
    await check(known, store);
    const added = ids('new', 250);
    const onTop = (count: number): string[] => [...added.slice(0, count).reverse(), ...known];
    const found = [];
    for (const count of [220, 250, 250, 250]) found.push(...(await check(onTop(count), store)).found);
    expect(found).toEqual(added);
  });
});

it('gives everything a list holds at the first poll, which a consumer drops, and nothing of it later', async () => {
  const items = ids('old', 450).map((id) => ({ id }));
  const trigger = defineTrigger({
    type: 'demo.list_item',
    strategy: 'polling',
    name: 'Item',
    description: 'Demo.',
    auth: { type: 'none' },
    props: {},
    wholeList: true,
    poll: () => Promise.resolve(items),
    dedupeKey: (item) => item.id,
  });
  const store = new MemoryStore();
  expect((await trigger.runPoll({ auth: answer({}), props: {}, store })).events).toHaveLength(450);
  expect((await trigger.runPoll({ auth: answer({}), props: {}, store })).events).toEqual([]);
});

it('starts nothing for an item that turns out not to count once it is opened, and opens it only once', async () => {
  const opened: string[] = [];
  const trigger = defineTrigger({
    type: 'demo.opened_item',
    strategy: 'polling',
    name: 'Item',
    description: 'Demo.',
    auth: { type: 'none' },
    props: {},
    poll: () => Promise.resolve(ids('item', 250)),
    load: (_ctx, item) => {
      opened.push(item);
      return Promise.resolve(opened.length % 2 ? item : null);
    },
    dedupeKey: (item: string) => item,
  });
  const store = new MemoryStore();
  await store.set('lastPolledAt', new Date().toISOString());
  const checks = [];
  for (let i = 0; i < 4; i += 1) checks.push(await trigger.runPoll({ auth: answer({}), props: {}, store }));
  expect(checks.map(({ events, more }) => [events.length, more])).toEqual([
    [50, true],
    [50, true],
    [25, false],
    [0, false],
  ]);
  expect(opened).toEqual(ids('item', 250));
});

describe('an app that lists more than a poll reads', () => {
  let listed: string[] = [];
  let cutAfter: number | undefined;
  const trigger = defineTrigger({
    type: 'test.new_item',
    strategy: 'polling',
    name: 'New item',
    description: 'Fires for each new item.',
    auth: { type: 'none' } as const,
    props: {},
    poll: ({ cut }) => {
      if (cutAfter !== undefined) cut(cutAfter);
      return Promise.resolve(listed.slice(0, cutAfter));
    },
    dedupeKey: (item: string) => item,
  });
  const auth = stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data: {} })));

  it('starts what was read, then goes on from now and says that some were left out', async () => {
    const store = new MemoryStore();
    const poll = (): Promise<PollResult<string>> => trigger.runPoll({ auth, props: {}, store });
    listed = [];
    await poll();
    const place = await store.get('lastPolledAt');

    listed = ids('new', 400);
    cutAfter = 150;
    expect(await poll()).toEqual({ events: listed.slice(0, 100), more: true, polledAt: place });
    expect(await poll()).toMatchObject({ events: listed.slice(100, 150), more: false, leftOutAfter: 150 });

    cutAfter = undefined;
    listed = ['later'];
    expect(await poll()).toEqual({ events: ['later'], more: false, polledAt: expect.any(String) as string });
  });

  it('says nothing of it at the first poll, which starts nothing', async () => {
    cutAfter = 150;
    listed = ids('old', 400);
    const result = await trigger.runPoll({ auth, props: {}, store: new MemoryStore() });
    expect(result).not.toHaveProperty('leftOutAfter');
  });
});
