import type { NormalizedRequest, NormalizedResponse } from '../../core/http/types';
import type { TriggerStore } from '../../core/trigger';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { MemoryStore } from '../../testing/memory-store';
import { newTask } from './new-task.polling';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-01T09:00:20.000Z');
const PROJECT = '1201234567890123';

interface Task {
  gid: string;
  created: number;
  /** When it was last changed, which being added to a project is too. */
  changed: number;
}

/** An Asana project: its tasks in the order they stand in it, narrowed by `modified_since` alone. */
function project(tasks: Task[], store: TriggerStore = new MemoryStore()) {
  let breaksAt = Infinity;
  const transport = new FakeTransport((request: NormalizedRequest): NormalizedResponse => {
    const url = new URL(request.url);
    if (url.pathname !== '/api/1.0/tasks' || url.searchParams.get('project') !== PROJECT) {
      return { status: 404, headers: {}, data: null };
    }
    const since = url.searchParams.get('modified_since');
    const hits = tasks.filter((task) => !since || task.changed >= Date.parse(since));
    const from = Number(url.searchParams.get('offset') ?? 0);
    const next = from + Number(url.searchParams.get('limit'));
    if (from >= breaksAt) return { status: 400, headers: {}, data: null };
    return {
      status: 200,
      headers: {},
      data: {
        data: hits
          .slice(from, next)
          .map(({ gid, created }) => ({ gid, created_at: new Date(created).toISOString() })),
        next_page: next < hits.length ? { offset: String(next) } : null,
      },
    };
  });
  const check = async (): Promise<string[]> => {
    jest.setSystemTime(Date.now() + MINUTE);
    const { events } = await newTask.runPoll({
      auth: stubAuth(transport, 'oauth2'),
      props: { project: PROJECT },
      store,
    });
    return events.map((task) => task.gid);
  };
  const breakAt = (task: number): void => void (breaksAt = task);
  return { tasks, transport, check, breakAt };
}

const old = (count: number): Task[] =>
  Array.from({ length: count }, (_, i) => ({
    gid: `old${i}`,
    created: START - (count - i) * HOUR,
    changed: START - (count - i) * HOUR,
  }));

/** A task created a second after the last check. */
const created = (gid: string): Task => ({ gid, created: Date.now() + 1_000, changed: Date.now() + 1_000 });

describe('asana.new_task', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START, doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'nextTick'] });
  });
  afterEach(() => jest.useRealTimers());

  it('starts nothing for a task that was there before, also when it is edited', async () => {
    const { tasks, check } = project(old(250));
    expect(await check()).toEqual([]);
    tasks[3]!.changed = Date.now();
    tasks[249]!.changed = Date.now();
    expect(await check()).toEqual([]);
    tasks.push(created('new'));
    expect(await check()).toEqual(['new']);
    expect(await check()).toEqual([]);
  });

  it('starts for an old task that is moved in from another project, once', async () => {
    const { tasks, check } = project(old(5));
    await check();
    const moved: Task = { gid: 'moved', created: START - 90 * 24 * HOUR, changed: Date.now() };
    tasks.unshift(moved);
    expect(await check()).toEqual(['moved']);

    tasks.shift();
    expect(await check()).toEqual([]);
    jest.setSystemTime(Date.now() + HOUR);
    tasks.unshift({ ...moved, changed: Date.now() });
    expect(await check()).toEqual([]);
  });

  it('still knows a task after thousands of newer ones', async () => {
    const { tasks, check } = project(old(5));
    await check();
    for (let round = 0; round < 15; round += 1) {
      for (let i = 0; i < 100; i += 1) tasks.push(created(`new${round}-${i}`));
      expect(await check()).toHaveLength(100);
      jest.setSystemTime(Date.now() + HOUR);
    }
    tasks[0]!.changed = Date.now();
    tasks[5]!.changed = Date.now();
    expect(await check()).toEqual([]);
  });

  it('takes a third of what the free plan allows in a minute to learn a project, at most', async () => {
    const { transport, check } = project(old(5_000));
    await check();
    expect(transport.requests).toHaveLength(50);
    await check();
    expect(transport.requests).toHaveLength(51);
  });

  it('starts only for tasks created from then on where a project is too large to know them all', async () => {
    const { tasks, transport, check } = project([...old(9_000), created('just before')]);
    expect(await check()).toEqual([]);
    expect(transport.requests).toHaveLength(51);
    tasks[0]!.changed = Date.now();
    tasks.push({ gid: 'moved', created: START - 90 * 24 * HOUR, changed: Date.now() }, created('new'));
    expect(await check()).toEqual(['new']);
    expect(transport.requests).toHaveLength(52);

    jest.setSystemTime(Date.now() + HOUR);
    tasks.at(-1)!.changed = Date.now();
    expect(await check()).toEqual([]);
  });

  it('starts nothing old when the first reading breaks off, and reads again', async () => {
    const store = new MemoryStore();
    await store.set('lastPolledAt', new Date(START).toISOString());
    const { tasks, check, breakAt } = project(old(450), store);
    tasks[440]!.changed = START + 1_000;
    tasks.push({ gid: 'new', created: START + 2_000, changed: START + 2_000 });
    breakAt(300);
    await expect(check()).rejects.toThrow();
    breakAt(Infinity);
    expect(await check()).toEqual(['new']);
  });

  it('goes on from an earlier version, which knew only the last tasks it had started', async () => {
    const store = new MemoryStore();
    await store.set('lastPolledAt', new Date(START).toISOString());
    await store.set('seen', ['old9']);
    const { tasks, check } = project(old(10), store);
    tasks[2]!.changed = START + 1_000;
    tasks[9]!.changed = START + 1_000;
    tasks.push({ gid: 'new', created: START + 2_000, changed: START + 2_000 });
    expect(await check()).toEqual(['new']);
    tasks[4]!.changed = Date.now();
    expect(await check()).toEqual([]);
  });
});
