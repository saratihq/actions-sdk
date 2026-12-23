import { defineTrigger } from '../../core/trigger';
import type { JsonValue } from '../../core/http/types';
import { INTERCOM_API_BASE, INTERCOM_HEADERS, intercomAuth } from './common';

/** Polling trigger — fires when an Intercom conversation is created (search on `created_at`, dedupe by id). */
export const NEW_CONVERSATION_TYPE = 'intercom.new_conversation';

const SEARCH_URL = `${INTERCOM_API_BASE}/conversations/search`;
const PER_PAGE = 100;
const LAG_MS = 5 * 60_000;

/** A normalised new-conversation event — trimmed to the fields workflows use. */
export interface IntercomConversationEvent {
  id: string;
  /** Unix seconds. */
  createdAt: number;
  updatedAt?: number;
  state?: string;
  title?: string;
  /** The initiating part's subject/body (e.g. an inbound email). */
  subject?: string;
  body?: string;
  authorType?: string;
  authorId?: string;
  authorName?: string;
  authorEmail?: string;
}

/** The Intercom conversation shape (the relevant fields). */
interface IntercomConversation {
  id?: string;
  created_at?: number;
  updated_at?: number;
  state?: string;
  title?: string;
  source?: {
    subject?: string;
    body?: string;
    author?: { type?: string; id?: string; name?: string; email?: string };
  };
}

/** The search/list envelope: matched conversations + a `pages.next.starting_after` cursor. */
interface IntercomConversationSearchResponse {
  conversations?: IntercomConversation[];
  total_count?: number;
  pages?: { next?: { starting_after?: string } | null };
}

function toEvent(c: IntercomConversation): IntercomConversationEvent {
  const author = c.source?.author;
  return {
    id: c.id ?? '',
    createdAt: c.created_at ?? 0,
    ...(typeof c.updated_at === 'number' ? { updatedAt: c.updated_at } : {}),
    ...(c.state ? { state: c.state } : {}),
    ...(c.title ? { title: c.title } : {}),
    ...(c.source?.subject ? { subject: c.source.subject } : {}),
    ...(c.source?.body ? { body: c.source.body } : {}),
    ...(author?.type ? { authorType: author.type } : {}),
    ...(author?.id ? { authorId: author.id } : {}),
    ...(author?.name ? { authorName: author.name } : {}),
    ...(author?.email ? { authorEmail: author.email } : {}),
  };
}

export const newConversation = defineTrigger({
  type: NEW_CONVERSATION_TYPE,
  strategy: 'polling',
  name: 'New conversation',
  description: 'Fires when a conversation is created in Intercom.',
  auth: intercomAuth,
  props: {},
  sampleData: {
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
  async *pagesSince({ auth, http, since, pages }): AsyncGenerator<IntercomConversationEvent[]> {
    const sinceSec = String(Math.floor(since / 1000));
    let startingAfter: string | undefined;
    do {
      const pagination: Record<string, JsonValue> = { per_page: pages.size(PER_PAGE) };
      if (startingAfter !== undefined) pagination.starting_after = startingAfter;
      const body: Record<string, JsonValue> = {
        // Where Intercom compares dates by day, `>` starts with the next day and `=` is the whole day itself.
        query: {
          operator: 'OR',
          value: [
            { field: 'created_at', operator: '=', value: sinceSec },
            { field: 'created_at', operator: '>', value: sinceSec },
          ],
        },
        sort: { field: 'created_at', order: 'ascending' },
        pagination,
      };
      const { data } = await http.post<IntercomConversationSearchResponse>(SEARCH_URL, {
        auth,
        headers: INTERCOM_HEADERS,
        body,
        idempotent: true,
      });
      const results = data.conversations ?? [];
      yield results.map(toEvent);
      startingAfter = results.length > 0 ? data.pages?.next?.starting_after : undefined;
    } while (startingAfter);
  },
  // Intercom doesn't say how long its search takes to list a new conversation.
  lagMs: LAG_MS,
  cursor: 's',
  // Up to 0.4.2 it asked for what is later than two seconds before its cursor, in whole seconds.
  earlierLagMs: 1_000,
  createdAt: (event): number => event.createdAt * 1000,
  dedupeKey: (event): string => event.id,
});
