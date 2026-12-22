import { ActionError } from '../../core/errors';

// Only models their vendor's page says are turned off; one it reroutes, such as gemini-2.5-pro, still answers.
const RETIRED = new Set(['gemini-2.0-flash', 'open-mistral-nemo']);

/** Fails a call to a model its vendor has turned off, before it is sent, saying to pick another. */
export function refuseRetiredModel(provider: string, model: string): void {
  if (!RETIRED.has(model)) return;
  throw new ActionError({
    code: 'invalid_input',
    message: `${provider}: ${model} has been retired and no longer answers; pick another model in this step`,
    retryable: false,
  });
}
