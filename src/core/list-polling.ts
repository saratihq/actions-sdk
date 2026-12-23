import { MAX_EVENTS_PER_POLL, type PollRead } from './backlog';
import type { PropsSchema } from './props';
import { refuseTooLong, SeenKeys } from './seen-keys';
import type { ListTriggerDefinition, PollingContext, TriggerStore } from './trigger';

/** Keeps what is written to it apart from `store` until `commit`. */
class HeldStore implements TriggerStore {
  private readonly held = new Map<string, unknown>();

  constructor(private readonly store: TriggerStore) {}

  get<T = unknown>(key: string): Promise<T | undefined> {
    return this.held.has(key) ? Promise.resolve(this.held.get(key) as T) : this.store.get<T>(key);
  }

  set(key: string, value: unknown): Promise<void> {
    this.held.set(key, value);
    return Promise.resolve();
  }

  async commit(): Promise<void> {
    for (const [key, value] of this.held) await this.store.set(key, value);
  }
}

/** Reads a list and returns the oldest items not remembered yet. While more wait, what `poll` saved and the time of the last poll stay as they were, so the next one finds the rest again. */
export async function readList<TProps extends PropsSchema, TItem>(
  def: ListTriggerDefinition<TProps, TItem>,
  ctx: PollingContext<TProps>,
): Promise<PollRead<TItem>> {
  await def.learn?.(ctx);
  const saved = new HeldStore(ctx.store);
  const items = await def.poll({ ...ctx, store: saved });
  if (def.wholeList) await saved.commit();
  const keys = items.map((item) => def.dedupeKey(item));
  if (def.wholeList) refuseTooLong(new Set(keys).size);
  const seen = await SeenKeys.load(ctx.store, def.memory?.name, def.memory?.room);
  const first = ctx.lastPolledAt === undefined;
  const silent = def.startsSilent && (first || (def.wholeList && !seen.stored));
  if (silent || (def.wholeList && seen.forgotPartOf(keys))) {
    await seen.remember(keys);
    return { events: [], more: false };
  }

  const fresh = oldestFirst(def, items, keys, seen);
  const now = first ? fresh : fresh.slice(0, MAX_EVENTS_PER_POLL);
  const events: TItem[] = [];
  for (const index of now) {
    const item = items[index] as TItem;
    const event = def.load ? await def.load(ctx, item) : item;
    if (event !== null) events.push(event);
  }

  const later = new Set(fresh.slice(now.length).map((index) => keys[index]));
  const more = later.size > 0;
  await seen.remember(more ? keys.filter((key) => !later.has(key)) : keys);
  if (def.wholeList) return { events, more };
  if (more) return { events, more, place: Date.parse(ctx.lastPolledAt as string) };
  await saved.commit();
  return { events, more };
}

/** Where the new items stand in the list, the oldest first. */
function oldestFirst<TProps extends PropsSchema, TItem>(
  def: ListTriggerDefinition<TProps, TItem>,
  items: TItem[],
  keys: string[],
  seen: SeenKeys,
): number[] {
  const fresh = seen.firstUnseen(keys);
  if (def.createdAt) {
    const times = new Map(fresh.map((index) => [index, def.createdAt?.(items[index] as TItem) || 0]));
    return fresh.sort((a, b) => (times.get(a) as number) - (times.get(b) as number));
  }
  // New items on top of a whole list, with known ones at its end: the oldest new one stands last.
  const onTop = def.wholeList && fresh[0] === 0 && seen.has(keys.at(-1) as string);
  return def.newestFirst || onTop ? fresh.reverse() : fresh;
}
