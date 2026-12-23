import { createHash } from 'node:crypto';

import { ActionError } from './errors';
import type { TriggerStore } from './trigger';

/** The most items of one list a trigger keeps track of. */
export const MAX_TRACKED = 100_000;

/** The keys a plain memory has room for: what every version up to 0.4.0 cuts `seen` to. */
const PLAIN_ROOM = 1000;

/** Characters one key takes in a packed memory, 48 bits of its hash. */
const PACKED_WIDTH = 8;

/** Last in a full plain memory that holds the whole list; a version that cuts the memory drops it. */
const WHOLE = 'sarati:whole-list';

/** Not iterable on purpose: a version up to 0.4.0, which would cut it and take old items for new, fails on it instead. */
interface PackedKeys {
  packed: string;
}

const pack = (key: string): string =>
  createHash('sha256').update(key).digest('base64').slice(0, PACKED_WIDTH);

function unpack({ packed }: PackedKeys): Set<string> {
  const keys = new Set<string>();
  for (let at = 0; at < packed.length; at += PACKED_WIDTH) keys.add(packed.slice(at, at + PACKED_WIDTH));
  return keys;
}

/** Throws for a list of more different items than a trigger can keep track of. */
export function refuseTooLong(items: number): void {
  if (items <= MAX_TRACKED) return;
  throw new ActionError({
    code: 'invalid_input',
    message: `this list holds ${items.toLocaleString('en-US')} items, more than the ${MAX_TRACKED.toLocaleString('en-US')} a trigger can keep track of. Use a shorter list or a smaller range.`,
    retryable: false,
  });
}

/** The keys of the items a trigger already knows: always every one its list held at the last poll, then earlier ones while there is room. */
export class SeenKeys {
  private constructor(
    private readonly store: TriggerStore,
    private readonly name: string,
    private readonly plainRoom: number,
    private keys: Set<string>,
    private packed: boolean,
    private readonly whole: boolean,
    /** Whether anything was remembered before, an empty list included. */
    readonly stored: boolean,
  ) {}

  static async load(store: TriggerStore, name = 'seen', plainRoom = PLAIN_ROOM): Promise<SeenKeys> {
    const value = await store.get<string[] | PackedKeys>(name);
    if (value !== undefined && !Array.isArray(value)) {
      return new SeenKeys(store, name, plainRoom, unpack(value), true, true, true);
    }
    const keys = new Set(value);
    // By length, repeats included, as an earlier version cut it.
    const whole = keys.delete(WHOLE) || (value?.length ?? 0) < plainRoom;
    return new SeenKeys(store, name, plainRoom, keys, false, whole, value !== undefined);
  }

  has(key: string): boolean {
    return this.keys.has(this.packed ? pack(key) : key);
  }

  /** Where in `list` each key stands for the first time that isn't remembered yet. */
  firstUnseen(list: string[]): number[] {
    const taken = new Set<string>();
    const found: number[] = [];
    for (const [index, key] of list.entries()) {
      if (taken.has(key) || this.has(key)) continue;
      taken.add(key);
      found.push(index);
    }
    return found;
  }

  /** Whether an earlier version forgot part of a list as long as `list`, so what is missing here may be old. */
  forgotPartOf(list: string[]): boolean {
    return !this.whole && list.length > this.plainRoom;
  }

  /** Remembers every key of `list` and keeps the earlier ones, so a list that comes back empty or cut short costs nothing. Written only when it changes. */
  async remember(list: string[]): Promise<void> {
    const current = new Set(list);
    refuseTooLong(current.size);
    if (this.stored && this.whole && list.every((key) => this.has(key))) return;

    const packed = this.packed || current.size >= this.plainRoom;
    const form = packed ? pack : (key: string): string => key;
    const earlier = this.packed === packed ? this.keys : [...this.keys].map(pack);
    const room = packed ? MAX_TRACKED + this.plainRoom : this.plainRoom;
    const all = [...new Set([...[...current].map(form), ...earlier])];
    if (packed) {
      await this.store.set(this.name, { packed: all.slice(0, room).join('') } satisfies PackedKeys);
    } else {
      await this.store.set(this.name, all.length < room ? all : [...all.slice(0, room - 1), WHOLE]);
    }
    this.packed = packed;
    this.keys = new Set(all.slice(0, room));
  }
}
