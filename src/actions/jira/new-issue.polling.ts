import { defineTrigger } from '../../core/trigger';
import { shortText } from '../../core/props';
import { instanceUrlProp, jiraAuth, jiraJson, resolveJiraBase } from './common';

/** Polling trigger — fires for each newly created Jira issue, the oldest first, deduped by id. */
export const NEW_ISSUE_TYPE = 'jira.new_issue';

const PAGE_SIZE = 100;
const MINUTE_MS = 60_000;

/** The issue fields requested back — trimmed to what workflows use. */
const ISSUE_FIELDS = 'summary,status,issuetype,priority,assignee,created,project';

/** A normalised Jira issue — trimmed to the fields workflows read. */
export interface JiraIssueEvent {
  /** Jira's numeric issue id (stable dedup key). */
  id: string;
  /** The human key, e.g. `ENG-123`. */
  key: string;
  summary: string;
  status?: string;
  issueType?: string;
  priority?: string;
  assignee?: string;
  /** ISO-8601 creation time. */
  created?: string;
  projectKey?: string;
}

/** The Jira search response envelope (the relevant fields). */
interface JiraSearchResponse {
  issues?: JiraIssue[];
  /** Missing on the last page. */
  nextPageToken?: string;
}

interface JiraIssue {
  id?: string;
  key?: string;
  fields?: {
    summary?: string;
    created?: string;
    status?: { name?: string } | null;
    issuetype?: { name?: string } | null;
    priority?: { name?: string } | null;
    assignee?: { displayName?: string } | null;
    project?: { key?: string } | null;
  };
}

function toEvent(issue: JiraIssue): JiraIssueEvent[] {
  if (typeof issue.id !== 'string') return [];
  const f = issue.fields ?? {};
  return [
    {
      id: issue.id,
      key: issue.key ?? '',
      summary: f.summary ?? '',
      ...(f.status?.name ? { status: f.status.name } : {}),
      ...(f.issuetype?.name ? { issueType: f.issuetype.name } : {}),
      ...(f.priority?.name ? { priority: f.priority.name } : {}),
      ...(f.assignee?.displayName ? { assignee: f.assignee.displayName } : {}),
      ...(f.created ? { created: f.created } : {}),
      ...(f.project?.key ? { projectKey: f.project.key } : {}),
    },
  ];
}

/** Escape a JQL string literal (double-quote and backslash). */
function jqlLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export const newIssue = defineTrigger({
  type: NEW_ISSUE_TYPE,
  strategy: 'polling',
  name: 'New issue',
  description: 'Fires when an issue is created in Jira.',
  auth: jiraAuth,
  props: {
    instanceUrl: instanceUrlProp(),
    projectKey: shortText({
      label: 'Project key',
      description: 'Restrict to one project, e.g. ENG. Leave empty for all projects.',
      required: false,
    }),
  },
  sampleData: {
    id: '10042',
    key: 'ENG-123',
    summary: 'Add user authentication to API endpoints',
    status: 'To Do',
    issueType: 'Task',
    priority: 'High',
    assignee: 'Sarah Chen',
    created: '2025-01-24T14:32:18.076+0000',
    projectKey: 'ENG',
  },
  async *pagesSince({ auth, props, http, since, pages }): AsyncGenerator<JiraIssueEvent[]> {
    const base = await resolveJiraBase(http, auth, props.instanceUrl);
    const scope = props.projectKey ? `project = "${jqlLiteral(props.projectKey)}" AND ` : '';
    // Counted back from now: a date in JQL is read in the time zone of the account's profile.
    const minutes = Math.ceil((Date.now() - since) / MINUTE_MS) + 1;
    const jql = `${scope}created >= "-${minutes}m" ORDER BY created ASC`;
    let nextPageToken: string | undefined;
    do {
      const res = await http.get<JiraSearchResponse>(`${base}/search/jql`, {
        auth,
        query: { jql, fields: ISSUE_FIELDS, maxResults: pages.size(PAGE_SIZE), nextPageToken },
      });
      const page = jiraJson(res);
      yield (page.issues ?? []).flatMap(toEvent);
      nextPageToken = page.nextPageToken;
    } while (nextPageToken);
  },
  createdAt: (issue) => Date.parse(issue.created ?? ''),
  // Jira's search can show an issue some time after it was created.
  lagMs: 60 * MINUTE_MS,
  earlierLagMs: 2 * MINUTE_MS,
  dedupeKey: (issue) => issue.id,
});
