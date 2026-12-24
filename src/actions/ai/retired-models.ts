// https://developers.openai.com/api/docs/deprecations names the day and the replacement for all nine.
const OPENAI_GPT_4_OFF = { by: 'gpt-6-luna', from: Date.UTC(2027, 0, 14), day: 'January 14, 2027' };
const REPLACED: ReadonlyMap<string, typeof OPENAI_GPT_4_OFF> = new Map(
  [
    'gpt-4o',
    'gpt-4o-2024-08-06',
    'gpt-4o-2024-11-20',
    'gpt-4o-mini',
    'gpt-4o-mini-2024-07-18',
    'gpt-4.1',
    'gpt-4.1-2025-04-14',
    'gpt-4.1-mini',
    'gpt-4.1-mini-2025-04-14',
  ].map((model) => [model, OPENAI_GPT_4_OFF]),
);

/** The model a call runs on: the one asked for, or the vendor's replacement from the day it is turned off. */
export function modelToRun(model: string): string {
  const replaced = REPLACED.get(model);
  return replaced && Date.now() >= replaced.from ? replaced.by : model;
}

/** A model as a picker shows it, with the one that takes over from it and when. */
export function modelLabel(model: string): string {
  const replaced = REPLACED.get(model);
  return replaced ? `${model} (${replaced.by} from ${replaced.day})` : model;
}
