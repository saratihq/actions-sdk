import { ActionError } from './errors';
import { SeenKeys } from './seen-keys';
import type { BacklogTriggerDefinition, PollingContext } from './trigger';
import type { PropsSchema } from './props';

/** The most events one poll returns; what is left waits in the app for the next one. */
export const MAX_EVENTS_PER_POLL = 100;

const MAX_PAGES_PER_POLL = 100;
const DEFAULT_LAG_MS = 60_000;

/** What one poll read of a backlog, oldest first. */
export interface BacklogRead<TItem> {
  events: TItem[];
  /** Whether more events wait in the app. */
  more: boolean;
}

/** Reads on from where the last poll stopped; the first one only remembers what is there. */
export async function readBacklog<TProps extends PropsSchema, TItem>(
  def: BacklogTriggerDefinition<TProps, TItem>,
  ctx: PollingContext<TProps>,
): Promise<BacklogRead<TItem>> {
  const { store } = ctx;
  const startedAt = Date.now();
  const first = ctx.lastPolledAt === undefined;
  const lag = def.lagMs ?? DEFAULT_LAG_MS;
  const unit = def.cursorInSeconds ? 1000 : 1;
  const cursor = ((await store.get<number>('cursor')) ?? Math.floor(startedAt / unit)) * unit;
  const since = Math.max(0, cursor - lag, (await store.get<number>('readUpTo')) ?? 0);

  const seen = await SeenKeys.load(store);
  const read = new Set<string>();
  const events: TItem[] = [];
  let latest = since;
  let pages = 0;
  let more = false;

  reading: for await (const page of def.pagesSince({ ...ctx, since })) {
    for (const item of page) {
      const at = def.createdAt(item);
      const key = def.dedupeKey(item);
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
    if (pages === MAX_PAGES_PER_POLL) {
      more = true;
      break;
    }
  }

  const newest = Math.max(cursor, Math.floor(Math.min(latest, startedAt) / unit) * unit);
  if (more) {
    // Left out of `cursor`, which an earlier version reads too: what an app has yet to list can only be younger than the lag.
    const readUpTo = Math.min(latest, startedAt - lag);
    if (!first && events.length === 0 && Math.max(newest - lag, readUpTo) <= since) {
      throw new ActionError({
        code: 'pagination_limit',
        message: `more than ${read.size.toLocaleString('en-US')} items were created at about the same time, more than one check can read, so it can't get past them`,
        retryable: false,
      });
    }
    await store.set('readUpTo', readUpTo);
  }
  await seen.remember([...read]);
  await store.set('cursor', newest / unit);
  return { events, more };
}
