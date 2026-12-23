import { ActionError } from '../../core/errors';

// Turned off by their vendor; one it reroutes, such as gemini-2.5-pro, still answers.
const RETIRED = new Set(['gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-2.0-flash', 'open-mistral-nemo']);

/** Fails a call to a model its vendor has turned off, before it is sent, saying to pick another. */
export function refuseRetiredModel(provider: string, model: string): void {
  if (!RETIRED.has(model)) return;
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
