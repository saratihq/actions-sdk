import { ActionError } from '../../core/errors';

// Turned off by their vendor; one it reroutes, such as gemini-2.5-pro, still answers.
const RETIRED: Readonly<Record<string, readonly string[]>> = {
  gemini: ['gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-2.0-flash'],
  mistral: ['open-mistral-nemo'],
};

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

/** The models of a provider its vendor has turned off, or undefined for none. */
export function retiredModels(provider: string): readonly string[] | undefined {
  return RETIRED[provider];
}

/** Fails a call to a model its vendor has turned off, before it is sent, saying to pick another. */
export function refuseRetiredModel(provider: string, model: string): void {
  if (!retiredModels(provider)?.includes(model)) return;
  throw new ActionError({
    code: 'invalid_input',
    message: `${provider}: ${model} has been retired and no longer answers; pick another model in this step`,
    retryable: false,
  });
}

/** The failure for a model its vendor says it does not have, which also covers one this key may not use. */
export function modelNotFound(provider: string, model: string, status: number): ActionError {
  return new ActionError({
    code: 'invalid_input',
    message: `${provider}: ${model} was not found, so it has been retired or this key cannot use it; pick another model in this step`,
    status,
    retryable: false,
  });
}
