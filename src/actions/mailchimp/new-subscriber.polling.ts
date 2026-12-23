import { ActionError } from '../../core/errors';
import { defineTrigger } from '../../core/trigger';
import { shortText } from '../../core/props';
import { mailchimpAuth, mailchimpBaseUrl, serverPrefixProp } from './common';

/** Polling trigger — fires for each new member of a Mailchimp audience, deduped by member id. */
export const NEW_SUBSCRIBER_TYPE = 'mailchimp.new_subscriber';

/** Page size for the `offset`/`count` cursor, the most Mailchimp gives. */
const PAGE_SIZE = 1000;

/** Safety cap on pages walked per poll, in case a provider reports a runaway `total_items`. */
const MAX_PAGES = 100;

/** Only what an event holds: a whole member is several times as large. */
const FIELDS = ['id', 'email_address', 'full_name', 'status', 'timestamp_opt', 'merge_fields']
  .map((name) => `members.${name}`)
  .concat('total_items')
  .join(',');

/** Re-scan overlap on the watermark so a boundary opt-in is never skipped; id-dedupe suppresses the repeat. */
const OVERLAP_MS = 120_000;

/** A member as the list-members endpoint returns it (fields we normalise). */
interface MailchimpMemberRow {
  id: string;
  email_address?: string;
  full_name?: string;
  status?: string;
  timestamp_opt?: string;
  merge_fields?: Record<string, unknown>;
}

/** The list-members response envelope. */
interface MailchimpMembersEnvelope {
  members?: MailchimpMemberRow[];
  total_items?: number;
}

/** A normalised new-subscriber event — what a workflow step receives. */
export interface MailchimpSubscriberEvent {
  /** Mailchimp's member id (MD5 of the lowercased email) — the dedup key. */
  id: string;
  email: string;
  fullName?: string;
  status: string;
  /** ISO timestamp of opt-in, when Mailchimp records one. */
  optedInAt?: string;
  mergeFields?: Record<string, unknown>;
}

export const newSubscriber = defineTrigger({
  type: NEW_SUBSCRIBER_TYPE,
  strategy: 'polling',
  name: 'New subscriber',
  description: 'Fires when a new member subscribes to a Mailchimp audience.',
  auth: mailchimpAuth,
  props: {
    serverPrefix: serverPrefixProp(),
    listId: shortText<true>({
      label: 'Audience id',
      description: 'The Mailchimp audience (list) to watch.',
      required: true,
    }),
  },
  sampleData: {
    id: 'f2a3c4d5e6b7a8f9c0d1e2f3a4b5c6d7',
    email: 'ada@example.com',
    fullName: 'Ada Lovelace',
    status: 'subscribed',
    optedInAt: '2026-07-18T18:17:02+00:00',
    mergeFields: { FNAME: 'Ada', LNAME: 'Lovelace' },
  },
  /** Page the whole `since_timestamp_opt` window: its order is best-effort only. */
  async poll({ auth, props, http, lastPolledAt, pages }): Promise<MailchimpSubscriberEvent[]> {
    const from = (lastPolledAt ? Date.parse(lastPolledAt) : Date.now()) - OVERLAP_MS;
    const url = `${mailchimpBaseUrl(props.serverPrefix)}/lists/${encodeURIComponent(props.listId)}/members`;
    const count = pages.size(PAGE_SIZE);
    const rows: MailchimpMemberRow[] = [];
    for (let page = 0; ; page += 1) {
      if (page === MAX_PAGES * pages.share) {
        throw new ActionError({
          code: 'pagination_limit',
          message: `Mailchimp lists more than ${(MAX_PAGES * PAGE_SIZE).toLocaleString('en-US')} new subscribers, more than one check can read`,
          retryable: false,
        });
      }
      const res = await http.get<MailchimpMembersEnvelope>(url, {
        auth,
        query: {
          status: 'subscribed',
          sort_field: 'timestamp_opt',
          sort_dir: 'DESC',
          since_timestamp_opt: new Date(from).toISOString(),
          fields: FIELDS,
          count,
          offset: page * count,
        },
      });
      const members = res.data.members ?? [];
      for (const member of members) rows.push(member);
      // Window drained: an empty page, or everything the filtered query reports.
      const totalItems = res.data.total_items ?? rows.length;
      if (members.length === 0 || rows.length >= totalItems) break;
    }
    return rows.map((member) => ({
      id: member.id,
      email: member.email_address ?? '',
      ...(member.full_name ? { fullName: member.full_name } : {}),
      status: member.status ?? '',
      ...(member.timestamp_opt ? { optedInAt: member.timestamp_opt } : {}),
      ...(member.merge_fields ? { mergeFields: member.merge_fields } : {}),
    }));
  },
  startsSilent: true,
  createdAt: (member) => Date.parse(member.optedInAt ?? ''),
  dedupeKey: (member): string => member.id,
});
