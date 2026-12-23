import { ActionError } from './errors';
import { isAnswerTooLarge } from './limits';
import type { PropsSchema } from './props';
import { SeenKeys } from './seen-keys';
import type { BacklogTriggerDefinition, PollingContext } from './trigger';

/** The most events one poll returns; what is left waits in the app for the next one. */
export const MAX_EVENTS_PER_POLL = 100;

const MAX_PAGES_PER_POLL = 100;
const DEFAULT_LAG_MS = 60_000;

/** For an app that can list an item minutes after it came. */
export const LATE_LISTING_MS = 5 * 60_000;

/** What one poll found, oldest first. */
export interface PollRead<TItem> {
  events: TItem[];
  /** Whether more events wait in the app. */
  more: boolean;
  /** What to save as the time of the last poll, in ms, where that isn't when this one started. */
  place?: number;
}

/** Every item created at `from` or later that was read is remembered, as long as the trigger still stands at `place`. */
interface Known {
  place: number;
  from: number;
  /** When a poll first stood there, by this side's clock. */
  reached: number;
}

/** Reads on from where the last poll stopped; the first one only remembers what is there. */
export async function readBacklog<TProps extends PropsSchema, TItem>(
  def: BacklogTriggerDefinition<TProps, TItem>,
  ctx: PollingContext<TProps>,
): Promise<PollRead<TItem>> {
  const { store, lastPolledAt } = ctx;
  const startedAt = Date.now();
  const first = lastPolledAt === undefined;
  const lag = def.lagMs ?? DEFAULT_LAG_MS;
  const unit = def.cursor === 's' ? 1000 : 1;
  const cursor = def.cursor && (await store.get<number>('cursor'));
  const lastPoll = first ? startedAt : Date.parse(lastPolledAt);
  const place = cursor === undefined ? Math.floor(lastPoll / unit) * unit : cursor * unit;
  const known = await store.get<Known>('known');
  // Another version moved on since: its memory reaches back no further than it looked.
  const standing = known?.place === place ? known : undefined;
  const from = standing ? standing.from : place - (def.earlierLagMs ?? lag);
  const since = Math.max(0, place - lag, from);

  const seen = await SeenKeys.load(store);
  const read = new Set<string>();
  const events: TItem[] = [];
  let latest = 0;
  let last: string | undefined;
  let pages = 0;
  let listed = 0;
  let more = false;

  reading: for await (const page of namingLast(def.pagesSince({ ...ctx, since }), () => last)) {
    for (const item of page) {
      const at = def.createdAt(item);
      const key = def.dedupeKey(item);
      last = key;
      if (at < since || read.has(key)) continue;
      const isNew = !first && !seen.has(key);
      if (isNew && events.length === MAX_EVENTS_PER_POLL) {
        more = true;
        break reading;
      }
      if (isNew) events.push(item);
      read.add(key);
      if (at > latest) latest = at;
    }
    pages += 1;
    listed += page.length;
    if (pages === MAX_PAGES_PER_POLL * ctx.pages.share) {
      more = true;
      break;
    }
  }

  // What an app has yet to list can only be younger than the lag.
  const readUpTo = more ? Math.max(since, Math.min(latest, startedAt - lag)) : since;
  const newest = Math.floor(Math.min(latest, startedAt) / unit) * unit;
  const next = def.cursor ? Math.max(place, newest) : more ? readUpTo : startedAt;
  if (more && !first && events.length === 0 && Math.max(next - lag, readUpTo) <= since) {
    throw new ActionError({
      code: 'pagination_limit',
      message: `more than ${listed.toLocaleString('en-US')} items were created at about the same time, more than one check can read, so it can't get past them`,
      retryable: false,
    });
  }
  await seen.remember([...read]);
  const reached = standing && next === place ? standing.reached : startedAt;
  // By now this poll has read all there will ever be of that second: the end of a burst isn't read again until something follows it.
  const settled = !more && startedAt - reached >= lag;
  await store.set('known', { place: next, from: settled ? next + 1000 : readUpTo, reached } satisfies Known);
  if (def.cursor) await store.set('cursor', next / unit);
  return { events, more, ...(def.cursor ? {} : { place: next }) };
}

/** The same pages; an answer that is too large says in its `detail` which item was the last one read. */
async function* namingLast<T>(pages: AsyncIterable<T>, last: () => string | undefined): AsyncGenerator<T> {
  try {
    yield* pages;
  } catch (err) {
    if (!isAnswerTooLarge(err)) throw err;
    const { code, message, retryable, detail } = err;
    throw new ActionError({
      code,
      message,
      retryable,
      detail: { ...(detail as object), after: last() },
      cause: err,
    });
  }
}
