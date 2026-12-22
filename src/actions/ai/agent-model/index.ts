import type { ApiKeyScheme, AuthHandle } from '../../../core/auth';
import { ActionError } from '../../../core/errors';
import type { HttpClient } from '../../../core/http/client';
import { claudeAuth, claudeTimeoutMs } from '../claude';
import { geminiAuth, geminiTimeoutMs } from '../gemini';
import { mistralAuth, mistralTimeoutMs } from '../mistral';
import { postModel } from '../model-call';
import { openaiAuth, openaiTimeoutMs } from '../openai';
import { modelToRun, refuseRetiredModel } from '../retired-models';
import { anthropicAgentAdapter } from './anthropic';
import { mistralAgentAdapter, openaiAgentAdapter } from './chat-completions';
import { geminiAgentAdapter } from './gemini';
import type { AgentModelAdapter, AgentModelRequest, AgentModelResult, AgentProvider } from './types';

/** The tool-aware model call the agent loop drives — an engine primitive, never a catalog action. */

const ADAPTERS: Record<AgentProvider, AgentModelAdapter> = {
  claude: anthropicAgentAdapter,
  openai: openaiAgentAdapter,
  mistral: mistralAgentAdapter,
  gemini: geminiAgentAdapter,
};

const TIMEOUT_MS: Record<AgentProvider, number> = {
  claude: claudeTimeoutMs,
  openai: openaiTimeoutMs,
  mistral: mistralTimeoutMs,
  gemini: geminiTimeoutMs,
};

/**
 * Generate one agent turn against `req.provider`; throws `invalid_input` for an unknown provider. `model` is the one
 * the turn ran on: the one asked for, or the vendor's replacement once it is turned off.
 */
export async function callAgentModel(
  asked: AgentModelRequest,
  auth: AuthHandle,
  http: HttpClient,
): Promise<AgentModelResult & { model: string }> {
  const req = { ...asked, model: modelToRun(asked.model) };
  const adapter = ADAPTERS[req.provider];
  if (!adapter) {
    throw new ActionError({
      code: 'invalid_input',
      message: `unsupported agent model provider: ${String(req.provider)}`,
      retryable: false,
    });
  }
  refuseRetiredModel(req.provider, req.model);
  const data = await postModel(http, {
    provider: req.provider,
    model: req.model,
    url: adapter.buildUrl(req),
    auth,
    headers: adapter.extraHeaders,
    body: adapter.buildBody(req),
    timeoutMs: TIMEOUT_MS[req.provider],
  });
  return { ...adapter.parseResponse(data, req), model: req.model };
}

/** The four provider adapters, exposed for targeted testing / advanced binding. */
export const agentModelAdapters = ADAPTERS;

/** The scheme each provider's model call authenticates with — the one its `generate_text` action declares. */
export const agentModelAuth: Record<AgentProvider, ApiKeyScheme> = {
  claude: claudeAuth,
  openai: openaiAuth,
  mistral: mistralAuth,
  gemini: geminiAuth,
};

export { anthropicAgentAdapter, openaiAgentAdapter, mistralAgentAdapter, geminiAgentAdapter };
export type {
  AgentConversationMessage,
  AgentModelAdapter,
  AgentModelRequest,
  AgentModelResult,
  AgentProvider,
  AgentToolCall,
  AgentToolChoice,
  AgentToolSchema,
  AgentTurnReplay,
  AgentUsage,
  JsonSchema,
} from './types';
