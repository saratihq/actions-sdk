import { SeenKeys } from '../../core/seen-keys';
import { defineTrigger, type PollingContext } from '../../core/trigger';
import { paginate, cursorInBody } from '../../core/http/pagination';
import type { QueryValue } from '../../core/http/types';
import { ASANA_API_BASE, type AsanaTask, asanaAuth, projectProp } from './common';

/**
 * Fires for each new task in a project. Polling, not webhooks: Asana's handshake needs an
 * `X-Hook-Secret` response HEADER, which the SDK's `HandshakeResponse` cannot set.
 */

export const NEW_TASK_TYPE = 'asana.new_task';

/** The task fields requested back — trimmed to what workflows use. */
const TASK_FIELDS = 'name,created_at,completed,permalink_url,assignee.name';

/** The most pages one poll reads: 25,000 tasks changed since the last one. */
const MAX_PAGES = 250;

/** The most tasks to know from the start: 50 requests, a third of what Asana's free plan allows in a minute. */
const MAX_KNOWN = 5_000;

/** Every key is kept: a task forgotten here would start a run once it is edited. */
const MEMORY = { name: 'seen', room: 0 };

/** Set once the project was read: only tasks created from this time (ms) on start a run; 0 where every task in it is known. */
const CREATED_SINCE_KEY = 'createdSince';

/** How long after a change Asana can take to list it. */
const LAG_MS = 60_000;

const created = (task: AsanaTask): number => Date.parse(task.created_at ?? '') || 0;

function readTasks(
  { http, auth }: Pick<PollingContext<never>, 'http' | 'auth'>,
  query: Record<string, QueryValue>,
  most: { maxPages: number; maxItems?: number; whenCut?: (read: number) => void },
): Promise<AsanaTask[]> {
  return paginate<AsanaTask>({
    http,
    auth,
    url: `${ASANA_API_BASE}/tasks`,
    query,
    extractItems: (res) => (res.data as { data?: AsanaTask[] }).data ?? [],
    nextPage: cursorInBody({ cursorPath: ['next_page', 'offset'], cursorParam: 'offset' }),
    anySize: true,
    ...most,
  });
}

export const newTask = defineTrigger({
  type: NEW_TASK_TYPE,
  strategy: 'polling',
  name: 'New task',
  description: 'Fires when a task is added to an Asana project.',
  auth: asanaAuth,
  props: {
    project: projectProp(true, 'Watch this project for new tasks (loaded live).'),
  },
  sampleData: {
    gid: '1201234567890123',
    name: 'Draft the launch checklist',
    created_at: '2025-01-24T14:32:18.076Z',
    completed: false,
    permalink_url: 'https://app.asana.com/0/1201234567890123/1209876543210987',
    assignee: { gid: '1200000000000001', name: 'Sarah Chen' },
  },
  memory: MEMORY,
  // Asana doesn't say when a task joined a project, and an edited one is listed like a new one: only a task not known yet is new.
  async learn({ auth, props, http, store, lastPolledAt }): Promise<void> {
    if ((await store.get(CREATED_SINCE_KEY)) !== undefined) return;
    const from = lastPolledAt === undefined ? Date.now() : Date.parse(lastPolledAt);
    const tasks = await readTasks(
      { http, auth },
      { project: props.project, limit: 100, opt_fields: 'created_at' },
      { maxPages: MAX_PAGES, maxItems: MAX_KNOWN + 1 },
    );
    const all = tasks.length <= MAX_KNOWN;
    if (all) {
      const seen = await SeenKeys.load(store, MEMORY.name, MEMORY.room);
      await seen.remember(tasks.filter((task) => created(task) < from).map((task) => task.gid));
    }
    await store.set(CREATED_SINCE_KEY, all ? 0 : from);
  },
  async poll({ auth, props, http, store, lastPolledAt, pages, cut }): Promise<AsanaTask[]> {
    if (lastPolledAt === undefined) return [];
    const createdSince = (await store.get<number>(CREATED_SINCE_KEY)) ?? 0;
    // `modified_since` is load-bearing: /tasks lists by position in the project and can't sort by time.
    const tasks = await readTasks(
      { http, auth },
      {
        project: props.project,
        modified_since: new Date(Date.parse(lastPolledAt) - LAG_MS).toISOString(),
        limit: pages.size(100),
        opt_fields: TASK_FIELDS,
      },
      { maxPages: MAX_PAGES * pages.share, whenCut: cut },
    );
    return tasks.filter((task) => created(task) >= createdSince);
  },
  createdAt: created,
  dedupeKey: (task) => task.gid,
});
