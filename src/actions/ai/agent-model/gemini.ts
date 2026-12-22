import type { JsonValue } from '../../../core/http/types';
import { asArray, asRecord } from '../generate-text';
import { answeredCalls, normalizeUsage, throwNoTurn, type ToolCallDraft, uniqueToolCalls } from './shared';
import type {
  AgentConversationMessage,
  AgentModelAdapter,
  AgentModelRequest,
  AgentModelResult,
  AgentToolCall,
  AgentToolSchema,
} from './types';

/**
 * Gemini `:generateContent` function calling — results thread by NAME, with an optional per-call `id`
 * that is the only way to disambiguate concurrent calls to the same function.
 */

/** Gemini omits the per-call id on older responses — synthesize a stable one. */
function synthesizeId(name: string, index: number): string {
  return `${name}_${index}`;
}

/**
 * The JSON Schema keywords Google's API reference says Gemini reads (`responseJsonSchema`); any other is left out,
 * and so are `$id` and `$anchor`, which only a reference by name needs.
 */
const GEMINI_SCHEMA_KEYS = new Set([
  '$defs',
  '$ref',
  'type',
  'format',
  'title',
  'description',
  'enum',
  'items',
  'prefixItems',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'anyOf',
  'oneOf',
  'properties',
  'additionalProperties',
  'required',
  'propertyOrdering',
]);

/** The keywords whose value names schemas, so its own keys are names and not keywords. */
const NAMED_SCHEMAS = new Set(['properties', '$defs']);
const NESTED_SCHEMAS = new Set(['items', 'prefixItems', 'anyOf', 'oneOf', 'additionalProperties']);

type SchemaObject = Record<string, unknown>;

/** `schema` with `fit` applied to every schema in it, the outermost first. */
function eachSchema(schema: unknown, fit: (one: SchemaObject) => SchemaObject): JsonValue {
  if (Array.isArray(schema)) return schema.map((one) => eachSchema(one, fit));
  const record = asRecord(schema);
  if (!record) return schema as JsonValue;
  return Object.fromEntries(
    Object.entries(fit(record)).map(([key, value]) => {
      if (NESTED_SCHEMAS.has(key)) return [key, eachSchema(value, fit)];
      if (!NAMED_SCHEMAS.has(key)) return [key, value as JsonValue];
      const named = Object.entries(asRecord(value) ?? {}).map(([name, one]) => [name, eachSchema(one, fit)]);
      return [key, Object.fromEntries(named) as JsonValue];
    }),
  );
}

const keysWhere = (schema: SchemaObject, keep: (key: string) => boolean): SchemaObject =>
  Object.fromEntries(Object.entries(schema).filter(([key]) => keep(key)));

/** Whether `ref` leads to a part of `schema`, by its path from the root. */
function leadsInto(schema: JsonValue, ref: unknown): boolean {
  if (ref === '#') return true;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return false;
  let at: unknown = schema;
  for (const step of ref.slice(2).split('/')) {
    const key = step.replace(/~1/g, '/').replace(/~0/g, '~');
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, key)) return false;
    at = (at as SchemaObject)[key];
  }
  return true;
}

/** A tool's JSON schema as Gemini takes it: no keyword it doesn't read, and no reference to a part that isn't sent. */
function geminiSchema(schema: unknown): JsonValue {
  const sent = eachSchema(schema, (one) => keysWhere(one, (key) => GEMINI_SCHEMA_KEYS.has(key)));
  return eachSchema(sent, (one) => {
    if (!('$ref' in one)) return one;
    // Gemini takes nothing beside a reference but other `$` keywords.
    return leadsInto(sent, one.$ref)
      ? keysWhere(one, (key) => key.startsWith('$'))
      : keysWhere(one, (key) => key !== '$ref');
  });
}

/** True for a schema that names no parameter: its tool is declared without one. */
function isNoParamSchema(schema: JsonValue): boolean {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const named = Object.keys(asRecord(schema.properties) ?? {}).length > 0;
  return (schema.type === undefined || schema.type === 'object') && !named;
}

/**
 * One bound tool → a Gemini `functionDeclaration`. As `parametersJsonSchema`, for its other field, `parameters`,
 * refuses the whole request over an object that does not say what it holds.
 */
function functionDeclaration(tool: AgentToolSchema): JsonValue {
  const schema = geminiSchema(tool.parameters);
  return {
    name: tool.name,
    description: tool.description,
    ...(isNoParamSchema(schema) ? {} : { parametersJsonSchema: schema }),
  };
}

// parseResponse gives `providerId` to an issued id equal to its own slot, so only synthesized ids match here.
function geminiIssuedId(call: AgentToolCall, index: number): string | undefined {
  if (call.providerId !== undefined) return call.providerId ?? undefined;
  return call.id === synthesizeId(call.name, index) ? undefined : call.id;
}

/** An assistant turn → a `model` content with a text part (if any) + `functionCall` parts. */
function modelContent(message: AgentConversationMessage): JsonValue {
  const parts: JsonValue[] = [];
  if (message.content) parts.push({ text: message.content });
  (message.toolCalls ?? []).forEach((call, index) => {
    const functionCall: Record<string, JsonValue> = {
      name: call.name,
      args: (call.input ?? {}) as JsonValue,
    };
    const issued = geminiIssuedId(call, index);
    if (issued !== undefined) functionCall.id = issued;
    parts.push({ functionCall });
  });
  return { role: 'model', parts: parts.length > 0 ? parts : [{ text: message.content }] };
}

/** Serialize the buffer to Gemini contents, merging runs of tool results into one user turn. */
function geminiContents(messages: readonly AgentConversationMessage[]): JsonValue {
  const answered = answeredCalls(messages);
  const out: JsonValue[] = [];
  let pendingResponses: JsonValue[] = [];
  const flush = (): void => {
    if (pendingResponses.length > 0) {
      out.push({ role: 'user', parts: pendingResponses });
      pendingResponses = [];
    }
  };
  for (const [at, message] of messages.entries()) {
    if (message.role === 'tool') {
      const answer = answered[at];
      const functionResponse: Record<string, JsonValue> = {
        name: answer?.call.name ?? message.toolCallId ?? '',
        response: { result: message.content },
      };
      // Only a Gemini-issued id disambiguates same-name calls; a synthesized or de-duplicated one is ours.
      const issued = answer && geminiIssuedId(answer.call, answer.index);
      if (issued !== undefined) functionResponse.id = issued;
      pendingResponses.push({ functionResponse });
      continue;
    }
    flush();
    if (message.role === 'user') out.push({ role: 'user', parts: [{ text: message.content }] });
    else out.push(modelContent(message));
  }
  flush();
  return out;
}

function buildBody(req: AgentModelRequest): JsonValue {
  const generationConfig: Record<string, JsonValue> = {};
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
  return {
    contents: geminiContents(req.messages),
    // Omit `tools` entirely when empty — Gemini 400s on an empty `functionDeclarations`.
    ...(req.tools.length > 0
      ? { tools: [{ functionDeclarations: req.tools.map(functionDeclaration) }] }
      : {}),
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };
}

function parseResponse(data: unknown): AgentModelResult {
  const parts = asArray(asRecord(asRecord(asArray(asRecord(data)?.candidates)?.[0])?.content)?.parts);
  if (!parts) throwNoTurn('gemini');
  const textParts: string[] = [];
  const drafts: ToolCallDraft[] = [];
  for (const raw of parts) {
    const part = asRecord(raw);
    const fnCall = asRecord(part?.functionCall);
    if (fnCall && typeof fnCall.name === 'string') {
      // Prefer the real id Gemini sends; synthesize only when the call carried none.
      const issued = typeof fnCall.id === 'string' && fnCall.id.length > 0 ? fnCall.id : undefined;
      drafts.push({
        id: issued ?? synthesizeId(fnCall.name, drafts.length),
        issued,
        name: fnCall.name,
        input: fnCall.args ?? {},
      });
    } else if (typeof part?.text === 'string') {
      textParts.push(part.text);
    }
  }
  const toolCalls = uniqueToolCalls(drafts).map((call, index) => {
    const issued = drafts[index]?.issued;
    return issued === synthesizeId(call.name, index) ? { ...call, providerId: issued } : call;
  });
  const text = textParts.join('');
  const usage = normalizeUsage(
    data,
    'usageMetadata',
    'promptTokenCount',
    'candidatesTokenCount',
    'totalTokenCount',
  );
  return { ...(text ? { text } : {}), toolCalls, ...(usage ? { usage } : {}) };
}

/** Gemini generateContent tool-aware adapter. */
export const geminiAgentAdapter: AgentModelAdapter = {
  buildUrl: (req) => `https://generativelanguage.googleapis.com/v1beta/models/${req.model}:generateContent`,
  buildBody,
  parseResponse,
};
