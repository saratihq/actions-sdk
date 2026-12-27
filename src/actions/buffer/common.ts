import type { ApiKeyScheme, AuthHandle } from '../../core/auth';
import { ActionError } from '../../core/errors';
import type { HttpClient } from '../../core/http/client';
import type { JsonValue } from '../../core/http/types';
import type { DropdownOption } from '../../core/props';

/** Shared Buffer building blocks: the single GraphQL endpoint, auth, and the channels a key can post to. */

export const BUFFER_API_URL = 'https://api.buffer.com';

/** The status each error code of Buffer's stands for, since most of them arrive with HTTP 200. */
const STATUS_OF_CODE: Record<string, number> = {
  UNAUTHENTICATED: 401,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  INSUFFICIENT_SCOPE: 403,
  NOT_FOUND: 404,
  RATE_LIMIT_EXCEEDED: 429,
  BAD_USER_INPUT: 400,
  GRAPHQL_PARSE_FAILED: 400,
  GRAPHQL_VALIDATION_FAILED: 400,
};

/** A GraphQL response envelope: `data` on success, `errors` on failure (still HTTP 200). */
export interface BufferResponse<T> {
  data?: T | null;
  errors?: Array<{ message?: string; path?: Array<string | number>; extensions?: { code?: string } }>;
}

const codesOf = (data: unknown): string[] => {
  const errors = (data as BufferResponse<unknown> | null)?.errors;
  return Array.isArray(errors) ? errors.map(({ extensions }) => extensions?.code ?? '') : [];
};

/** A personal API key, sent as a bearer token. */
export const bufferAuth: ApiKeyScheme = {
  type: 'apiKey',
  origins: ['https://api.buffer.com', 'https://uploads.buffer.com'],
  in: 'header',
  name: 'Authorization',
  prefix: 'Bearer ',
  keyCheck: {
    url: `${BUFFER_API_URL}/`,
    reads: 'channels',
    body: { query: '{ account { id } }' },
    verdictOf: (status, data) => {
      const codes = codesOf(data);
      // Its docs name one code for a wrong key, its server sends the other.
      if (codes.includes('UNAUTHENTICATED') || codes.includes('UNAUTHORIZED')) return 'refused';
      if (codes.includes('FORBIDDEN') || codes.includes('INSUFFICIENT_SCOPE')) return 'limited';
      return codes.length > 0 && status < 400 ? 'unknown' : undefined;
    },
  },
};

/** A failure in Buffer's own words; `partial` when the request itself was done and only its result could not be read. */
export function bufferError(message: string, status: number, code?: string, partial = false): ActionError {
  return new ActionError({
    code: 'provider_error',
    message: `Buffer: ${message}`,
    status,
    detail: { provider: 'buffer', ...(code ? { code } : {}), ...(partial ? { partial } : {}) },
  });
}

/** Run a GraphQL operation and return its `data`; `idempotent` lets a read be sent again after a lost connection. */
export async function bufferGraphql<T>(
  http: HttpClient,
  auth: AuthHandle,
  query: string,
  variables: Record<string, JsonValue> = {},
  options: { idempotent?: boolean } = {},
): Promise<T> {
  const { status, data: body } = await http.post<BufferResponse<T> | null>(BUFFER_API_URL, {
    auth,
    body: { query, variables },
    idempotent: options.idempotent ?? false,
    throwOnError: false,
  });
  const ok = status >= 200 && status < 300;
  // An answer that names a result is a result, even where a part of it could not be read.
  const data = body?.data;
  if (ok && data && Object.keys(data).length > 0 && !Object.values(data).includes(null)) return data;
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const first = errors[0];
  const code = first?.extensions?.code;
  throw bufferError(
    first?.message ?? (ok ? 'the answer held no result' : `HTTP ${status}`),
    STATUS_OF_CODE[code ?? ''] ?? (ok ? 502 : status),
    code,
    errors.some(({ path }) => Array.isArray(path) && path.length > 1),
  );
}

/** One social account or page connected to Buffer. */
export interface BufferChannel {
  id: string;
  name: string;
  displayName?: string | null;
  /** What it is in words, e.g. "LinkedIn Page". */
  descriptor: string;
  service: string;
  type: string;
  organizationId: string;
  isDisconnected: boolean;
  isLocked: boolean;
  isQueuePaused: boolean;
}

const CHANNEL_FIELDS =
  'id name displayName descriptor service type organizationId isDisconnected isLocked isQueuePaused';

const ORGANIZATIONS_QUERY = '{ account { organizations { id name } } }';

const CHANNELS_QUERY = `query Channels($input: ChannelsInput!) {
  channels(input: $input) { ${CHANNEL_FIELDS} }
}`;

const CHANNEL_QUERY = `query Channel($input: ChannelInput!) {
  channel(input: $input) { ${CHANNEL_FIELDS} }
}`;

/** Whether Buffer can only remind somebody to post there by hand: personal Instagram profiles and Facebook groups. */
export function remindsOnly({ service, type }: Pick<BufferChannel, 'service' | 'type'>): boolean {
  return (service === 'instagram' && type === 'profile') || (service === 'facebook' && type === 'group');
}

/** Every channel of every organization the key's account belongs to. */
export async function listBufferChannels(
  http: HttpClient,
  auth: AuthHandle,
): Promise<Array<BufferChannel & { organization: string }>> {
  const { account } = await bufferGraphql<{ account: { organizations: { id: string; name: string }[] } }>(
    http,
    auth,
    ORGANIZATIONS_QUERY,
    {},
    { idempotent: true },
  );
  const found: Array<BufferChannel & { organization: string }> = [];
  for (const { id, name } of account.organizations) {
    const { channels } = await bufferGraphql<{ channels: BufferChannel[] }>(
      http,
      auth,
      CHANNELS_QUERY,
      { input: { organizationId: id } },
      { idempotent: true },
    );
    found.push(...channels.map((channel) => ({ ...channel, organization: name })));
  }
  return found;
}

/** One channel by its id. */
export async function getBufferChannel(
  http: HttpClient,
  auth: AuthHandle,
  id: string,
): Promise<BufferChannel> {
  const { channel } = await bufferGraphql<{ channel: BufferChannel }>(
    http,
    auth,
    CHANNEL_QUERY,
    { input: { id } },
    { idempotent: true },
  );
  return channel;
}

/** Live channel picker; a locked channel takes no posts, so it is left out. */
export async function channelOptions(http: HttpClient, auth: AuthHandle): Promise<DropdownOption<string>[]> {
  const channels = (await listBufferChannels(http, auth)).filter(({ isLocked }) => !isLocked);
  const severalOrganizations = new Set(channels.map(({ organizationId }) => organizationId)).size > 1;
  return channels.map((channel) => {
    const facts = [
      channel.descriptor,
      ...(severalOrganizations ? [channel.organization] : []),
      ...(remindsOnly(channel) ? ['reminder only'] : []),
      ...(channel.isDisconnected ? ['reconnect it in Buffer'] : []),
    ];
    return { label: `${channel.displayName || channel.name} (${facts.join(', ')})`, value: channel.id };
  });
}
