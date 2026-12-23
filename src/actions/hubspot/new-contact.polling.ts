import { defineTrigger } from '../../core/trigger';
import type { JsonValue } from '../../core/http/types';
import { HUBSPOT_API_BASE, type HubspotObject, hubspotAuth } from './common';

/**
 * Fires when a contact is created. Polling, not webhooks: HubSpot's webhooks are app-level, with no
 * public API to register a per-portal hook with a runtime secret. `createdate` filters take epoch-millis.
 */
export const NEW_CONTACT_TYPE = 'hubspot.new_contact';

const SEARCH_URL = `${HUBSPOT_API_BASE}/crm/v3/objects/contacts/search`;
const PAGE_LIMIT = 100;
const LAG_MS = 5 * 60_000;
/** Contact properties fetched on every poll (HubSpot returns only what you ask for). */
const CONTACT_PROPERTIES = ['email', 'firstname', 'lastname', 'phone', 'company', 'createdate'];

/** A normalised new-contact event — trimmed to the fields workflows use. */
export interface HubspotContactEvent {
  id: string;
  /** ISO-8601 creation time (HubSpot `createdAt`). */
  createdAt: string;
  email?: string;
  firstname?: string;
  lastname?: string;
  /** The full requested property map, for workflows that read other fields. */
  properties: Record<string, string | null>;
}

/** The CRM v3 search envelope (the relevant fields). */
interface HubspotSearchResponse {
  results?: HubspotObject[];
  total?: number;
  paging?: { next?: { after?: string } };
}

function toEvent(o: HubspotObject): HubspotContactEvent {
  const p = o.properties ?? {};
  return {
    id: o.id,
    createdAt: o.createdAt ?? '',
    ...(p.email ? { email: p.email } : {}),
    ...(p.firstname ? { firstname: p.firstname } : {}),
    ...(p.lastname ? { lastname: p.lastname } : {}),
    properties: p,
  };
}

export const newContact = defineTrigger({
  type: NEW_CONTACT_TYPE,
  strategy: 'polling',
  name: 'New contact',
  description: 'Fires when a contact is created in HubSpot.',
  auth: hubspotAuth,
  props: {},
  sampleData: {
    id: '512',
    createdAt: '2024-01-17T19:55:04.281Z',
    email: 'jane@example.com',
    firstname: 'Jane',
    lastname: 'Doe',
    properties: {
      email: 'jane@example.com',
      firstname: 'Jane',
      lastname: 'Doe',
      phone: '+15551234567',
      company: 'Acme',
      createdate: '2024-01-17T19:55:04.281Z',
    },
  },
  async *pagesSince({ auth, http, since, pages }): AsyncGenerator<HubspotContactEvent[]> {
    let after: string | undefined;
    do {
      const body: Record<string, JsonValue> = {
        filterGroups: [{ filters: [{ propertyName: 'createdate', operator: 'GTE', value: String(since) }] }],
        sorts: [{ propertyName: 'createdate', direction: 'ASCENDING' }],
        properties: CONTACT_PROPERTIES,
        limit: pages.size(PAGE_LIMIT),
      };
      if (after !== undefined) body.after = after;
      const { data } = await http.post<HubspotSearchResponse>(SEARCH_URL, { auth, body, idempotent: true });
      const results = data.results ?? [];
      yield results.map(toEvent);
      after = results.length > 0 ? data.paging?.next?.after : undefined;
    } while (after !== undefined);
  },
  // HubSpot says only that its search lists a new contact after "a few moments"; an import can take longer.
  lagMs: LAG_MS,
  cursor: 'ms',
  earlierLagMs: 60_000,
  createdAt: (event): number => Date.parse(event.properties.createdate ?? event.createdAt),
  dedupeKey: (event): string => event.id,
});
