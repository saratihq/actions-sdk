import { type AuthHandle, type AuthScheme, redactorOf } from './auth';
import { type ManifestEntry, toManifestEntry } from './catalog';
import { ActionError, scrubError } from './errors';
import { HttpClient } from './http/client';
import { type CredentialScope, credentialScope, scopeHandle } from './http/credential-scope';
import type { JsonValue } from './http/types';
import { parseProps, type PropsSchema, type PropsValue } from './props';
import { refuseTooLong, SeenKeys } from './seen-keys';
import { type BacklogRead, MAX_EVENTS_PER_POLL, readBacklog } from './backlog';

/** Minimal durable KV the runtime provides for dedup + cursor/watermark state. */
export interface TriggerStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

interface TriggerBase<TProps extends PropsSchema> {
  type: string;
  name: string;
  description: string;
  auth: AuthScheme;
  props: TProps;
  /** Example event payload for the UI/AI author; never used at runtime. */
  sampleData?: JsonValue;
}

// ─── polling ───

export interface PollingContext<TProps extends PropsSchema> {
  auth: AuthHandle;
  props: PropsValue<TProps>;
  http: HttpClient;
  store: TriggerStore;
  /** ISO timestamp of the last successful poll; undefined on the first run. */
  lastPolledAt?: string;
}

interface PollingBase<TProps extends PropsSchema, TItem> extends TriggerBase<TProps> {
  strategy: 'polling';
  /** Stable id per item so an item seen in a prior poll is not re-emitted. */
  dedupeKey(item: TItem): string;
}

/** Polls a list. */
export interface ListTriggerDefinition<TProps extends PropsSchema, TItem> extends PollingBase<TProps, TItem> {
  /** `poll` returns everything the list holds, however old, rather than what is recent. More than 100 new items then come in several polls. */
  wholeList?: boolean;
  /** With `wholeList`: the first poll returns nothing, instead of the list for the consumer to drop. */
  startsSilent?: boolean;
  /** With `wholeList`: where, and how many, keys earlier versions of this trigger kept, if not 1,000 in `seen`. */
  memory?: { name: string; room: number };
  /** Fetch candidate items (newest-relevant first); dedup happens in the SDK. */
  poll(ctx: PollingContext<TProps>): Promise<TItem[]>;
}

/** Polls items that carry the time they were created; each poll reads on from where the last one stopped, so a burst or a break loses nothing. */
export interface BacklogTriggerDefinition<TProps extends PropsSchema, TItem> extends PollingBase<
  TProps,
  TItem
> {
  /** The items created at `since` (ms) or later, oldest first, a page at a time; read only as far as a poll needs. Earlier ones may come along and are skipped. */
  pagesSince(ctx: PollingContext<TProps> & { since: number }): AsyncIterable<TItem[]>;
  /** The time `pagesSince` sorts by, in ms. */
  createdAt(item: TItem): number;
  /** How long after its creation the app can take to list an item; a minute unless set. */
  lagMs?: number;
  /** Set where versions up to 0.4.2 saved this trigger's `cursor` in seconds. */
  cursorInSeconds?: boolean;
}

export type PollingTriggerDefinition<TProps extends PropsSchema, TItem> =
  ListTriggerDefinition<TProps, TItem> | BacklogTriggerDefinition<TProps, TItem>;

export interface PollInput {
  auth: AuthHandle;
  props: Record<string, unknown>;
  store: TriggerStore;
  http?: HttpClient;
}

export interface PollResult<TItem> {
  events: TItem[];
  polledAt: string;
  /** Whether more events wait in the app for the next poll. */
  more: boolean;
}

export type PollingTrigger<TProps extends PropsSchema, TItem> = PollingTriggerDefinition<TProps, TItem> & {
  /** Poll once: validate props, fetch, dedupe against the store, advance the watermark. */
  runPoll(input: PollInput): Promise<PollResult<TItem>>;
  toManifest(): ManifestEntry;
};

// ─── webhook ───

/** An inbound webhook request as the SDK sees it. */
export interface WebhookRequest {
  /** Lower-cased header names. */
  headers: Record<string, string>;
  /** Parsed JSON body. */
  body: unknown;
  /** Exact bytes as received — required for signature verification. */
  rawBody?: string;
}

/** The synchronous reply to a provider verification challenge. */
export interface HandshakeResponse {
  status: number;
  body?: JsonValue;
}

/** Durable, JSON-serialisable handle from `onEnable`; `subscriptionId` is what `onDisable` deletes. */
export interface WebhookRegistration {
  subscriptionId: string;
  [key: string]: JsonValue;
}

export interface WebhookContext<TProps extends PropsSchema> {
  auth: AuthHandle;
  props: PropsValue<TProps>;
  http: HttpClient;
  store: TriggerStore;
  /** The public URL the provider should call — passed to registration. */
  webhookUrl: string;
  /** Per-trigger signing secret shared by `onEnable` and `verify`; empty for app-level webhooks. */
  secret: string;
}

export interface WebhookTriggerDefinition<TProps extends PropsSchema, TItem> extends TriggerBase<TProps> {
  strategy: 'webhook';
  /** Register a subscription at `ctx.webhookUrl` signed with `ctx.secret`; omit for app-level webhooks. */
  onEnable?(ctx: WebhookContext<TProps>): Promise<WebhookRegistration | void>;
  /** Remove the subscription `onEnable` created, by `registration.subscriptionId`. */
  onDisable?(ctx: WebhookContext<TProps> & { registration?: WebhookRegistration }): Promise<void>;
  /** Echo a provider verification challenge (Slack `url_verification`). Return null to ignore. */
  handshake?(request: WebhookRequest): HandshakeResponse | null;
  /** Authenticate the request (HMAC signature). Return false to reject. */
  verify?(request: WebhookRequest, secrets: Record<string, string>): boolean;
  /** Transform an authentic request into zero or more events. */
  onRequest(ctx: WebhookContext<TProps> & { request: WebhookRequest }): Promise<TItem[]> | TItem[];
  /** Optional dedup key so provider retries don't double-fire. */
  dedupeKey?(item: TItem): string;
}

export interface HandleWebhookInput {
  auth: AuthHandle;
  props: Record<string, unknown>;
  store: TriggerStore;
  request: WebhookRequest;
  http?: HttpClient;
  webhookUrl?: string;
  /** The per-trigger signing secret — surfaced to `onRequest` via `ctx.secret`. */
  secret?: string;
  /** Verification secrets (e.g. `{ signingSecret }`); passed to `verify`. */
  secrets?: Record<string, string>;
}

export interface EnableInput {
  auth: AuthHandle;
  props: Record<string, unknown>;
  store: TriggerStore;
  webhookUrl: string;
  /** The per-trigger signing secret to register the subscription with. */
  secret: string;
  http?: HttpClient;
}

export interface DisableInput extends EnableInput {
  /** The handle `enable` returned; hands `onDisable` the subscription to delete. */
  registration?: WebhookRegistration;
}

export interface WebhookTrigger<TProps extends PropsSchema, TItem> extends WebhookTriggerDefinition<
  TProps,
  TItem
> {
  /** Register the subscription and return the handle to persist (or undefined for app-level webhooks). */
  enable(input: EnableInput): Promise<WebhookRegistration | undefined>;
  /** Deregister the subscription named by `input.registration`. */
  disable(input: DisableInput): Promise<void>;
  /** Answer a verification handshake, or null if this request isn't one. */
  handleHandshake(request: WebhookRequest): HandshakeResponse | null;
  /** Verify (if configured), transform, and dedupe an inbound request into events. */
  handleRequest(input: HandleWebhookInput): Promise<TItem[]>;
  toManifest(): ManifestEntry;
}

// ─── factory ───

const TYPE_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

export function defineTrigger<TProps extends PropsSchema, TItem>(
  def: PollingTriggerDefinition<TProps, TItem>,
): PollingTrigger<TProps, TItem>;
export function defineTrigger<TProps extends PropsSchema, TItem>(
  def: WebhookTriggerDefinition<TProps, TItem>,
): WebhookTrigger<TProps, TItem>;
export function defineTrigger<TProps extends PropsSchema, TItem>(
  def: PollingTriggerDefinition<TProps, TItem> | WebhookTriggerDefinition<TProps, TItem>,
): PollingTrigger<TProps, TItem> | WebhookTrigger<TProps, TItem> {
  if (!TYPE_PATTERN.test(def.type)) {
    throw new ActionError({
      code: 'invalid_input',
      message: `invalid trigger type "${def.type}" — expected "<slug>.<action>"`,
      retryable: false,
    });
  }
  const manifest = (): ManifestEntry =>
    toManifestEntry({
      type: def.type,
      name: def.name,
      description: def.description,
      auth: def.auth,
      props: def.props,
    });

  const scope = credentialScope(def.auth);
  return def.strategy === 'polling'
    ? buildPollingTrigger(def, manifest, scope)
    : buildWebhookTrigger(def, manifest, scope);
}

// The items whose key isn't remembered yet, each key once; every key is remembered.
async function unseen<TItem>(
  store: TriggerStore,
  items: TItem[],
  keyOf: (item: TItem) => string,
): Promise<TItem[]> {
  const seen = await SeenKeys.load(store);
  const keys = items.map(keyOf);
  const fresh = firstUnseen(seen, keys).map((index) => items[index] as TItem);
  await seen.remember(keys);
  return fresh;
}

/** Where in `keys` each one stands for the first time that isn't remembered yet. */
function firstUnseen(seen: SeenKeys, keys: string[]): number[] {
  const taken = new Set<string>();
  const found: number[] = [];
  for (const [index, key] of keys.entries()) {
    if (taken.has(key) || seen.has(key)) continue;
    taken.add(key);
    found.push(index);
  }
  return found;
}

async function readWholeList<TProps extends PropsSchema, TItem>(
  def: ListTriggerDefinition<TProps, TItem>,
  ctx: PollingContext<TProps>,
): Promise<BacklogRead<TItem>> {
  const items = await def.poll(ctx);
  const keys = items.map((item) => def.dedupeKey(item));
  refuseTooLong(new Set(keys).size);
  const seen = await SeenKeys.load(ctx.store, def.memory?.name, def.memory?.room);
  const first = ctx.lastPolledAt === undefined;
  if ((def.startsSilent && (first || !seen.stored)) || seen.forgotPartOf(keys)) {
    await seen.remember(keys);
    return { events: [], more: false };
  }

  const fresh = firstUnseen(seen, keys);
  // Known items at the end and none on top: new ones are put on top, so the oldest stands last.
  if (fresh[0] === 0 && seen.has(keys.at(-1) as string)) fresh.reverse();
  const now = first ? fresh : fresh.slice(0, MAX_EVENTS_PER_POLL);
  const later = new Set(fresh.slice(now.length).map((index) => keys[index]));
  await seen.remember(later.size > 0 ? keys.filter((key) => !later.has(key)) : keys);
  return { events: now.map((index) => items[index] as TItem), more: later.size > 0 };
}

function readPoll<TProps extends PropsSchema, TItem>(
  def: PollingTriggerDefinition<TProps, TItem>,
  ctx: PollingContext<TProps>,
): Promise<BacklogRead<TItem>> {
  if ('pagesSince' in def) return readBacklog(def, ctx);
  if (def.wholeList) return readWholeList(def, ctx);
  return def
    .poll(ctx)
    .then((items) => unseen(ctx.store, items, def.dedupeKey.bind(def)))
    .then((events) => ({ events, more: false }));
}

async function scrubbed<T>(auth: AuthHandle, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw scrubError(err, redactorOf(auth));
  }
}

function buildPollingTrigger<TProps extends PropsSchema, TItem>(
  def: PollingTriggerDefinition<TProps, TItem>,
  manifest: () => ManifestEntry,
  scope: CredentialScope | null,
): PollingTrigger<TProps, TItem> {
  return {
    ...def,
    async runPoll(input: PollInput): Promise<PollResult<TItem>> {
      return scrubbed(input.auth, async () => {
        const props = parseProps(def.props, input.props);
        const http = input.http ?? new HttpClient();
        const lastPolledAt = await input.store.get<string>('lastPolledAt');
        const auth = scopeHandle(scope, input.auth);
        const ctx = { auth, props, http, store: input.store, ...(lastPolledAt ? { lastPolledAt } : {}) };
        const { events, more } = await readPoll(def, ctx);
        const polledAt = new Date().toISOString();
        await input.store.set('lastPolledAt', polledAt);
        return { events, polledAt, more };
      });
    },
    toManifest: manifest,
  };
}

function buildWebhookTrigger<TProps extends PropsSchema, TItem>(
  def: WebhookTriggerDefinition<TProps, TItem>,
  manifest: () => ManifestEntry,
  scope: CredentialScope | null,
): WebhookTrigger<TProps, TItem> {
  return {
    ...def,
    async enable(input: EnableInput): Promise<WebhookRegistration | undefined> {
      if (!def.onEnable) return undefined;
      return scrubbed(input.auth, async () => {
        const props = parseProps(def.props, input.props);
        const http = input.http ?? new HttpClient();
        const auth = scopeHandle(scope, input.auth);
        const registration = await def.onEnable?.({
          auth,
          props,
          http,
          store: input.store,
          webhookUrl: input.webhookUrl,
          secret: input.secret,
        });
        return registration ?? undefined;
      });
    },
    async disable(input: DisableInput): Promise<void> {
      if (!def.onDisable) return;
      await scrubbed(input.auth, async () => {
        const props = parseProps(def.props, input.props);
        const http = input.http ?? new HttpClient();
        const auth = scopeHandle(scope, input.auth);
        await def.onDisable?.({
          auth,
          props,
          http,
          store: input.store,
          webhookUrl: input.webhookUrl,
          secret: input.secret,
          ...(input.registration ? { registration: input.registration } : {}),
        });
      });
    },
    handleHandshake(request: WebhookRequest): HandshakeResponse | null {
      return def.handshake ? def.handshake(request) : null;
    },
    async handleRequest(input: HandleWebhookInput): Promise<TItem[]> {
      return scrubbed(input.auth, async () => {
        if (def.verify && !def.verify(input.request, input.secrets ?? {})) {
          throw new ActionError({
            code: 'provider_error',
            message: 'webhook signature verification failed',
            status: 401,
            retryable: false,
          });
        }
        const props = parseProps(def.props, input.props);
        const http = input.http ?? new HttpClient();
        const auth = scopeHandle(scope, input.auth);
        const events = await def.onRequest({
          auth,
          props,
          http,
          store: input.store,
          webhookUrl: input.webhookUrl ?? '',
          secret: input.secret ?? '',
          request: input.request,
        });

        const dedupeKey = def.dedupeKey?.bind(def);
        return dedupeKey ? unseen(input.store, events, dedupeKey) : events;
      });
    },
    toManifest: manifest,
  };
}
