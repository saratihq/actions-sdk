import { defineTrigger } from '../../core/trigger';
import type { JsonValue } from '../../core/http/types';
import { dropdown } from '../../core/props';
import { databaseOptions, NOTION_API_BASE, NOTION_HEADERS, notionAuth } from './common';

/** Polling trigger — fires for each page created in a Notion database after the trigger is enabled. */
export const NOTION_NEW_PAGE_TYPE = 'notion.new_page';

/** Re-scan overlap (2 min) so a page created mid-poll is never missed; dedupe kills the double. */
const OVERLAP_MS = 120_000;

/** A normalised new-page event — trimmed to the fields a workflow reads. */
export interface NotionPageEvent {
  /** Notion page id (UUID). */
  id: string;
  url: string;
  /** ISO 8601 creation time. */
  createdTime: string;
  /** ISO 8601 last-edit time. */
  lastEditedTime: string;
  /** Raw Notion property values, keyed by the database's columns. */
  properties: Record<string, JsonValue>;
  databaseId: string;
}

/** A Notion page object as the query endpoint returns it (fields read). */
interface NotionPageResult {
  object?: string;
  id?: string;
  url?: string;
  created_time?: string;
  last_edited_time?: string;
  properties?: Record<string, JsonValue>;
}

interface QueryEnvelope {
  results?: NotionPageResult[];
  has_more?: boolean;
  next_cursor?: string | null;
}

export const newPage = defineTrigger({
  type: NOTION_NEW_PAGE_TYPE,
  strategy: 'polling',
  name: 'New page',
  description: 'Fires when a page (database row) is created in a Notion database.',
  auth: notionAuth,
  props: {
    databaseId: dropdown<string, true>({
      label: 'Database',
      description: 'Loaded live; type to search.',
      required: true,
      options: ({ auth, http, search: term }) => databaseOptions(http, auth, term),
    }),
  },
  sampleData: {
    id: '59833787-2cf9-4fdf-8782-e53db20768a5',
    url: 'https://www.notion.so/Ada-Lovelace-59833787',
    createdTime: '2026-07-20T19:05:00.000Z',
    lastEditedTime: '2026-07-20T19:05:00.000Z',
    properties: { Name: { title: [{ plain_text: 'Ada Lovelace' }] } },
    databaseId: '2f26ee68-df30-4251-aad4-8ddc420cba3d',
  },
  async *pagesSince({ auth, props, http, since, pages }): AsyncGenerator<NotionPageEvent[]> {
    const url = `${NOTION_API_BASE}/databases/${encodeURIComponent(props.databaseId)}/query`;
    let cursor: string | null | undefined;
    do {
      const body: Record<string, JsonValue> = {
        filter: { timestamp: 'created_time', created_time: { on_or_after: new Date(since).toISOString() } },
        sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
        page_size: pages.size(100),
      };
      if (cursor) body.start_cursor = cursor;
      const { data } = await http.post<QueryEnvelope>(url, {
        auth,
        headers: NOTION_HEADERS,
        body,
        idempotent: true,
      });
      yield (data.results ?? []).flatMap((page) =>
        typeof page.id === 'string'
          ? [
              {
                id: page.id,
                url: page.url ?? '',
                createdTime: page.created_time ?? '',
                lastEditedTime: page.last_edited_time ?? '',
                properties: page.properties ?? {},
                databaseId: props.databaseId,
              },
            ]
          : [],
      );
      cursor = data.has_more ? data.next_cursor : undefined;
    } while (cursor);
  },
  createdAt: (event) => Date.parse(event.createdTime),
  // Notion gives a page's creation to the minute.
  lagMs: OVERLAP_MS,
  dedupeKey: (event): string => event.id,
});
