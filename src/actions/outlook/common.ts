import type { AuthHandle, OAuth2Scheme } from '../../core/auth';
import type { HttpClient } from '../../core/http/client';
import { type NextPageFn, paginate } from '../../core/http/pagination';
import type { JsonValue } from '../../core/http/types';
import type { DropdownOption } from '../../core/props';

/** Shared Outlook (Microsoft Graph v1.0) building blocks: `/me` endpoints, the `@odata.nextLink` cursor, send shape. */

export const GRAPH_ME_BASE = 'https://graph.microsoft.com/v1.0/me';

/** Outlook authenticates with an OAuth2 bearer access token (Microsoft identity), attached by the transport. */
export const outlookAuth: OAuth2Scheme = {
  type: 'oauth2',
  origins: ['https://graph.microsoft.com'],
  scopes: ['Mail.Read', 'Mail.Send', 'Mail.ReadWrite'],
};

/** A Graph email address (name + address). */
export interface GraphEmailAddress {
  name?: string;
  address?: string;
}

/** A Graph recipient wrapper. */
export interface GraphRecipient {
  emailAddress?: GraphEmailAddress;
}

/** An Outlook message, trimmed to the fields reads surface. */
export interface OutlookMessage {
  id: string;
  subject?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  receivedDateTime?: string;
  sentDateTime?: string;
  isRead?: boolean;
  hasAttachments?: boolean;
  webLink?: string;
  conversationId?: string;
}

/** An Outlook mail folder. */
export interface OutlookMailFolder {
  id: string;
  displayName: string;
  parentFolderId?: string;
  childFolderCount?: number;
  unreadItemCount?: number;
  totalItemCount?: number;
}

/** The fields we `$select` for a message list/read. */
export const MESSAGE_SELECT =
  'id,subject,bodyPreview,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,isRead,hasAttachments,webLink,conversationId';

/** Graph pagination: `@odata.nextLink` is a fully-formed absolute URL, returned verbatim. */
export const odataNextLink: NextPageFn = (response) => {
  const next = (response.data as { ['@odata.nextLink']?: unknown })['@odata.nextLink'];
  return typeof next === 'string' && next.length > 0 ? next : null;
};

/** The requests Outlook takes from one app at a time for one mailbox. */
const AT_ONCE = 4;

/** Every folder in `folderId`, or in the whole mailbox, however deep, named by the ones it is in (`Inbox / Invoices`). Graph lists one level a call. */
async function foldersIn(
  http: HttpClient,
  auth: AuthHandle,
  folderId?: string,
): Promise<DropdownOption<string>[]> {
  const list = (url: string): Promise<OutlookMailFolder[]> =>
    paginate<OutlookMailFolder>({
      http,
      auth,
      url,
      query: { $top: 100 },
      extractItems: (res) => (res.data as { value?: OutlookMailFolder[] }).value ?? [],
      nextPage: odataNextLink,
    });
  const below = (id: string): string => `${mailFolderUrl(id)}/childFolders`;

  const found: DropdownOption<string>[] = [];
  let parents: { url: string; path: string }[] = [
    { url: folderId ? below(folderId) : `${GRAPH_ME_BASE}/mailFolders`, path: '' },
  ];
  while (parents.length > 0) {
    const now = parents.slice(0, AT_ONCE);
    const levels = await Promise.all(now.map(({ url }) => list(url)));
    parents = parents.slice(AT_ONCE);
    for (const [index, folders] of levels.entries()) {
      for (const { id, displayName, childFolderCount } of folders) {
        const label = `${now[index]?.path}${displayName}`;
        found.push({ label, value: id });
        if (childFolderCount) parents.push({ url: below(id), path: `${label} / ` });
      }
    }
  }
  return found;
}

export const mailFolderUrl = (id: string): string => `${GRAPH_ME_BASE}/mailFolders/${encodeURIComponent(id)}`;

/** Folders deleted in Outlook: they move to Deleted Items and keep their id. */
export const deletedFolders = async (http: HttpClient, auth: AuthHandle): Promise<Set<string>> =>
  new Set((await foldersIn(http, auth, 'deleteditems')).map(({ value }) => value));

/** Live folder picker: all folders of the mailbox but the deleted ones. */
export async function folderOptions(http: HttpClient, auth: AuthHandle): Promise<DropdownOption<string>[]> {
  const deleted = await deletedFolders(http, auth);
  return (await foldersIn(http, auth))
    .filter(({ value }) => !deleted.has(value))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Parse a comma/semicolon-separated address list into Graph's recipient shape; blank yields `[]`. */
export function toRecipients(csv: string | undefined): Array<{ emailAddress: { address: string } }> {
  if (!csv) return [];
  return csv
    .split(/[,;]/)
    .map((address) => address.trim())
    .filter((address) => address.length > 0)
    .map((address) => ({ emailAddress: { address } }));
}

/** Build the Graph `sendMail` request body from the friendly props. */
export function buildSendMailBody(input: {
  to: string;
  subject: string;
  body: string;
  html?: boolean;
  cc?: string;
  bcc?: string;
  saveToSentItems?: boolean;
}): Record<string, JsonValue> {
  const message: Record<string, JsonValue> = {
    subject: input.subject,
    body: { contentType: input.html ? 'HTML' : 'Text', content: input.body },
    toRecipients: toRecipients(input.to),
  };
  const cc = toRecipients(input.cc);
  const bcc = toRecipients(input.bcc);
  if (cc.length > 0) message.ccRecipients = cc;
  if (bcc.length > 0) message.bccRecipients = bcc;
  return { message, saveToSentItems: input.saveToSentItems ?? true };
}
