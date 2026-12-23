import { ActionError } from './errors';
import { isAnswerTooLarge } from './limits';

/** How a poll pages: with the sizes its app allows, or a share of them where its answers would be too large. */
export interface Pages {
  /** 1 for the full size, 2 for half of it, and so on. */
  readonly share: number;
  /** How many items to ask for in one page, where the app gives at most `most`. */
  size(most: number): number;
}

/** Reads with full pages, and again from the start with half as many items in each while an answer is too large, down to a single one. */
export async function readInPages<T>(read: (pages: Pages) => Promise<T>): Promise<T> {
  for (let share = 1; ; share *= 2) {
    let largest = 0;
    const size = (most: number): number => {
      const items = Math.max(1, Math.floor(most / share));
      largest = Math.max(largest, items);
      return items;
    };
    try {
      return await read({ share, size });
    } catch (err) {
      if (!isAnswerTooLarge(err) || largest === 0) throw err;
      if (largest === 1) throw itemTooLarge(err);
    }
  }
}

function itemTooLarge(err: ActionError): ActionError {
  const { after } = err.detail as { after?: string };
  const where = after === undefined ? '' : ` It comes right after ${after}.`;
  return new ActionError({
    code: err.code,
    message: `One item is too large for a trigger to read, and it can't get past it.${where}`,
    retryable: false,
    detail: err.detail,
    cause: err,
  });
}
