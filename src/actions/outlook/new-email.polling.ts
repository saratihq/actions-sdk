import { LATE_LISTING_MS } from '../../core/backlog';
import { defineTrigger } from '../../core/trigger';
import { ActionError } from '../../core/errors';
import type { HttpResponse } from '../../core/http/client';
import { dropdown } from '../../core/props';
import {
  deletedFolders,
  folderOptions,
  mailFolderUrl,
  MESSAGE_SELECT,
  type OutlookMessage,
  outlookAuth,
} from './common';

/** Polling trigger — fires once per new message in one folder, deduped by message id. Never the whole mailbox: a mail that is moved gets a new id, and would count again. */
export const OUTLOOK_NEW_EMAIL_TYPE = 'outlook.new_email';

/** Page size for the list call. */
const TOP = 50;

/** A normalised "new email" event — trimmed to the fields workflows use. */
export interface OutlookNewEmailEvent {
  id: string;
  subject?: string;
  /** Sender display name. */
  fromName?: string;
  /** Sender address. */
  fromAddress?: string;
  receivedDateTime?: string;
  bodyPreview?: string;
  isRead?: boolean;
  hasAttachments?: boolean;
  webLink?: string;
  conversationId?: string;
  /** Recipient addresses on the `To:` line. */
  to: string[];
}

/** The list response envelope (the fields read). */
interface MessagesListResponse {
  value?: OutlookMessage[];
  /** Absolute URL of the next page; absent/empty on the last page. */
  '@odata.nextLink'?: string;
}

/** Also for the folder of another account, whose id means nothing in this mailbox. */
function folderGone(cause?: ActionError): ActionError {
  return new ActionError({
    code: 'invalid_input',
    message:
      'The folder this trigger watches is not in this mailbox any more: it was deleted, or the trigger uses another account now. Choose another folder, or none for the inbox.',
    retryable: false,
    ...(cause ? { status: cause.status, cause } : {}),
  });
}

/** Transform a Graph message into the normalised event, or null if it has no id. */
function toEvent(message: OutlookMessage): OutlookNewEmailEvent | null {
  if (!message.id) return null;
  const fromName = message.from?.emailAddress?.name;
  const fromAddress = message.from?.emailAddress?.address;
  return {
    id: message.id,
    ...(message.subject !== undefined ? { subject: message.subject } : {}),
    ...(fromName !== undefined ? { fromName } : {}),
    ...(fromAddress !== undefined ? { fromAddress } : {}),
    ...(message.receivedDateTime !== undefined ? { receivedDateTime: message.receivedDateTime } : {}),
    ...(message.bodyPreview !== undefined ? { bodyPreview: message.bodyPreview } : {}),
    ...(message.isRead !== undefined ? { isRead: message.isRead } : {}),
    ...(message.hasAttachments !== undefined ? { hasAttachments: message.hasAttachments } : {}),
    ...(message.webLink !== undefined ? { webLink: message.webLink } : {}),
    ...(message.conversationId !== undefined ? { conversationId: message.conversationId } : {}),
    to: (message.toRecipients ?? [])
      .map((r) => r.emailAddress?.address)
      .filter((a): a is string => Boolean(a)),
  };
}

export const newEmail = defineTrigger({
  type: OUTLOOK_NEW_EMAIL_TYPE,
  strategy: 'polling',
  name: 'New email',
  description:
    'Fires when a new email arrives in the inbox of the connected Outlook mailbox, or in a folder you pick.',
  auth: outlookAuth,
  props: {
    folder: dropdown<string, false>({
      label: 'Folder',
      description:
        'Defaults to the inbox. In another folder, mail counts when it is put there within five minutes after it came, as a rule in Outlook does.',
      required: false,
      options: ({ auth, http }) => folderOptions(http, auth),
    }),
  },
  sampleData: {
    id: 'AAMkAGUAAAwTW09AAA=',
    subject: 'You have late tasks!',
    fromName: 'Microsoft Planner',
    fromAddress: 'noreply@planner.office365.com',
    receivedDateTime: '2026-07-20T18:20:11Z',
    bodyPreview: 'Three tasks are past due…',
    isRead: false,
    hasAttachments: false,
    webLink: 'https://outlook.office365.com/owa/?ItemID=AAMkAGUAAAwTW09AAA%3D',
    conversationId: 'AAQkAGUAAAwTW09AAA=',
    to: ['me@example.com'],
  },
  async *pagesSince({ auth, props, http, since, pages }): AsyncGenerator<OutlookNewEmailEvent[]> {
    // Only the first page carries a query; later pages ride @odata.nextLink verbatim.
    let url: string | undefined = `${mailFolderUrl(props.folder || 'inbox')}/messages`;
    let empty = true;
    // $filter and $orderby must share receivedDateTime in the same order, or Graph 400s with InefficientFilter.
    let query: Record<string, string | number> | undefined = {
      $select: MESSAGE_SELECT,
      $orderby: 'receivedDateTime asc',
      $top: pages.size(TOP),
      $filter: `receivedDateTime ge ${new Date(since).toISOString()}`,
    };
    while (url) {
      const res: HttpResponse<MessagesListResponse> = await http
        .get<MessagesListResponse>(url, { auth, ...(query ? { query } : {}) })
        .catch((err: unknown) => {
          throw props.folder && err instanceof ActionError && err.status === 404 ? folderGone(err) : err;
        });
      const events = (res.data.value ?? []).map(toEvent).filter((event) => event !== null);
      if (events.length > 0) empty = false;
      yield events;
      url = res.data['@odata.nextLink'] || undefined;
      query = undefined;
    }
    if (empty && props.folder && (await deletedFolders(http, auth)).has(props.folder)) throw folderGone();
  },
  createdAt: (event) => Date.parse(event.receivedDateTime ?? ''),
  lagMs: LATE_LISTING_MS,
  earlierLagMs: 120_000,
  /** Dedupe on the immutable message id. */
  dedupeKey: (event): string => event.id,
});
