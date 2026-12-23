import { LATE_LISTING_MS } from '../../core/backlog';
import { cursorInBody, paginate } from '../../core/http/pagination';
import { defineTrigger, type TriggerStore } from '../../core/trigger';
import { dropdown, shortText } from '../../core/props';
import { GMAIL_API_BASE, gmailAuth, labelOptions } from './common';

/**
 * Fires once per new message matching the optional Gmail search. Polling, not push: Gmail's only push
 * mechanism (`users.watch`) delivers to a Cloud Pub/Sub topic, never a per-connection URL.
 */

export const GMAIL_NEW_EMAIL_TYPE = 'gmail.new_email';

/** Page size for the list call, the most Gmail gives: it holds ids only. */
const MAX_RESULTS = 500;
/** The most pages one poll reads: 100,000 messages. */
const MAX_PAGES = 200;
/** How far back versions up to 0.4.3 looked; they are sure to remember no more. */
const EARLIER_LAG_MS = 120_000;

/** A normalised "new email" event — headers + snippet, trimmed to what workflows use. */
export interface GmailNewEmailEvent {
  id: string;
  threadId?: string;
  subject?: string;
  /** Raw `From:` header, e.g. `Jane <jane@example.com>`. */
  from?: string;
  /** Raw `Date:` header. */
  date?: string;
  snippet?: string;
  /** Epoch-ms string of the internal receive time. */
  internalDate?: string;
  labelIds: string[];
}

/** A message ref from the list endpoint. */
interface GmailListRef {
  id: string;
  threadId?: string;
}

/** The list response envelope (the fields read). */
interface GmailListResponse {
  messages?: GmailListRef[];
  nextPageToken?: string;
}

/** One `payload.headers[]` entry. */
interface GmailHeader {
  name?: string;
  value?: string;
}

/** The `format=metadata` message response (the fields read). */
interface GmailMetadataMessage {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: { headers?: GmailHeader[] };
}

/** Case-insensitive header lookup over the metadata headers array. */
function header(headers: GmailHeader[] | undefined, name: string): string | undefined {
  const lower = name.toLowerCase();
  return headers?.find((h) => (h.name ?? '').toLowerCase() === lower)?.value;
}

/** The addresses of a header line, in lower case. */
const addresses = (line = ''): string[] =>
  line
    .toLowerCase()
    .split(',')
    .map((one) =>
      one
        .slice(one.lastIndexOf('<') + 1)
        .replace('>', '')
        .trim(),
    )
    .filter((address) => address.includes('@'));

/** Whether the message was sent to others only: one sent to yourself is in the inbox too, or names your address again. */
function onlySent({ labelIds = [], payload }: GmailMetadataMessage): boolean {
  if (!labelIds.includes('SENT') || labelIds.includes('INBOX')) return false;
  const to = ['To', 'Cc', 'Bcc'].flatMap((name) => addresses(header(payload?.headers, name)));
  return !addresses(header(payload?.headers, 'From')).some((address) => to.includes(address));
}

/** Transform a metadata message into the normalised event. */
function toEvent(message: GmailMetadataMessage, id: string): GmailNewEmailEvent {
  const headers = message.payload?.headers;
  const subject = header(headers, 'Subject');
  const from = header(headers, 'From');
  const date = header(headers, 'Date');
  return {
    id,
    ...(message.threadId !== undefined ? { threadId: message.threadId } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(date !== undefined ? { date } : {}),
    ...(message.snippet !== undefined ? { snippet: message.snippet } : {}),
    ...(message.internalDate !== undefined ? { internalDate: message.internalDate } : {}),
    labelIds: message.labelIds ?? [],
  };
}

const props = {
  query: shortText({
    label: 'Search query',
    description:
      'A Gmail search, e.g. is:unread. Defaults to in:inbox, or with a label to all its mail except what you sent to others.',
    required: false,
  }),
  label: dropdown<string, false>({
    label: 'Label',
    description: 'Restrict to a single label — loaded live.',
    required: false,
    options: ({ auth, http }) => labelOptions(http, auth),
  }),
};

export const newEmail = defineTrigger({
  type: GMAIL_NEW_EMAIL_TYPE,
  strategy: 'polling',
  name: 'New email',
  description: 'Fires when a new email matching the search arrives in the connected Gmail mailbox.',
  auth: gmailAuth,
  props,
  sampleData: {
    id: '18f1a2b3c4d5e6f7',
    threadId: '18f1a2b3c4d5e6f7',
    subject: 'Welcome to the team',
    from: 'Jane Doe <jane@example.com>',
    date: 'Mon, 20 Jul 2026 11:20:11 -0700',
    snippet: 'Glad to have you aboard…',
    internalDate: '1784412011000',
    labelIds: ['INBOX', 'UNREAD'],
  },
  async poll({ auth, props: p, http, store, lastPolledAt, pages, cut }): Promise<GmailNewEmailEvent[]> {
    const base = p.query?.trim() ? p.query : wholeLabel(p) ? '' : 'in:inbox';
    const refs = await paginate<GmailListRef>({
      http,
      auth,
      url: `${GMAIL_API_BASE}/messages`,
      // Bound by `after:` so a burst larger than one page is paged in full, not truncated to the head window.
      query: {
        q: `${base} after:${await afterEpochSeconds(store, lastPolledAt)}`.trim(),
        maxResults: pages.size(MAX_RESULTS),
        labelIds: p.label,
      },
      extractItems: (res) => (res.data as GmailListResponse).messages ?? [],
      nextPage: cursorInBody({ cursorPath: ['nextPageToken'], cursorParam: 'pageToken' }),
      maxPages: MAX_PAGES * pages.share,
      whenCut: cut,
      anySize: true,
    });
    return refs.map(({ id }) => ({ id, labelIds: [] }));
  },
  startsSilent: true,
  newestFirst: true,
  async load({ auth, props: p, http }, { id }): Promise<GmailNewEmailEvent | null> {
    const { data } = await http.get<GmailMetadataMessage>(
      `${GMAIL_API_BASE}/messages/${encodeURIComponent(id)}`,
      {
        auth,
        query: { format: 'metadata', metadataHeaders: ['Subject', 'From', 'Date', 'To', 'Cc', 'Bcc'] },
      },
    );
    if (wholeLabel(p) && p.label !== 'SENT' && onlySent(data)) return null;
    return toEvent(data, id);
  },
  /** Dedupe on the immutable Gmail message id. */
  dedupeKey: (event): string => event.id,
});

/** Whether to watch all of a label, which a filter may give to mail it keeps out of the inbox: with no search of the author's own. */
function wholeLabel({ query, label }: { query?: string; label?: string }): boolean {
  return Boolean(label) && label !== 'INBOX' && !query?.trim();
}

/** The Gmail `after:` bound in epoch seconds: as long before the last poll as Gmail can list a message late, but never before `from`, where this memory begins. */
async function afterEpochSeconds(store: TriggerStore, lastPolledAt?: string): Promise<number> {
  const lastPoll = lastPolledAt === undefined ? Date.now() : Date.parse(lastPolledAt);
  let from = await store.get<number>('from');
  if (from === undefined) {
    from = lastPoll - EARLIER_LAG_MS;
    await store.set('from', from);
  }
  return Math.floor(Math.max(lastPoll - LATE_LISTING_MS, from) / 1000);
}
