export const LIVE = process.env.ORCHESTR_LIVE === '1';

/** `describe` that runs only under ORCHESTR_LIVE; otherwise skips with a visible reason. */
export function liveDescribe(name: string, fn: () => void): void {
  if (LIVE) {
    describe(name, fn);
  } else {
    describe.skip(`${name} [skipped: set ORCHESTR_LIVE=1 to run live]`, fn);
  }
}

/** The last line of a live run: which models it tested and which it skipped, by the variable holding each one's key. */
export function reportLive(keys: Readonly<Record<string, string>>): void {
  const models = Object.entries(keys);
  const tested = models.filter(([, key]) => process.env[key]).map(([model]) => model);
  const skipped = models.filter(([, key]) => !process.env[key]).map(([model, key]) => `${model} (no ${key})`);
  console.log(`live: TESTED ${tested.join(', ') || 'nothing'}; SKIPPED ${skipped.join(', ') || 'nothing'}`);
}
