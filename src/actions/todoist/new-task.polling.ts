import { SeenKeys } from '../../core/seen-keys';
import { defineTrigger } from '../../core/trigger';
import { paginate } from '../../core/http/pagination';
import {
  TODOIST_API_BASE,
  type TodoistPage,
  type TodoistTask,
  projectProp,
  todoistAuth,
  todoistNextPage,
} from './common';

/** Polling trigger (`todoist.new_task`) — fires for each new active task; Todoist has no per-connection webhook to register. */
export const NEW_TASK_TYPE = 'todoist.new_task';

/** The most tasks Todoist sends in one page. */
const PAGE_SIZE = 200;

/** Every version up to 0.4.0 read only this many tasks, so its memory lacks the ones after them. */
const EARLIER_MAX = 200;

/** Set once the memory covers the whole list. */
const READS_ALL_KEY = 'readsEveryTask';

export const newTask = defineTrigger({
  type: NEW_TASK_TYPE,
  strategy: 'polling',
  wholeList: true,
  name: 'New task',
  description: 'Fires when a task is added in Todoist.',
  auth: todoistAuth,
  props: {
    project: projectProp(false, 'Restrict to this project (loaded live); omit to watch all tasks.'),
  },
  sampleData: {
    id: '2995104339',
    content: 'Draft the launch checklist',
    description: '',
    project_id: '2203306141',
    priority: 4,
    is_completed: false,
    url: 'https://todoist.com/showTask?id=2995104339',
    due: { date: '2025-01-25', string: 'tomorrow' },
    labels: ['launch'],
  },
  async poll({ auth, props, http, store, lastPolledAt }): Promise<TodoistTask[]> {
    const tasks = await paginate<TodoistTask>({
      auth,
      http,
      url: `${TODOIST_API_BASE}/tasks`,
      query: { project_id: props.project, limit: PAGE_SIZE },
      extractItems: (res) => (res.data as TodoistPage<TodoistTask>)?.results ?? [],
      nextPage: todoistNextPage,
      anySize: true,
    });
    if (await store.get(READS_ALL_KEY)) return tasks;
    // Tasks an earlier version never read are known once, not new; the mark comes last, so a stop in between repeats this.
    if (lastPolledAt && tasks.length > EARLIER_MAX) {
      await (await SeenKeys.load(store)).remember(tasks.map((task) => task.id));
    }
    await store.set(READS_ALL_KEY, true);
    return tasks;
  },
  dedupeKey: (task) => task.id,
});
