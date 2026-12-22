import { HttpClient } from '../../../core/http/client';
import type { JsonValue, NormalizedRequest } from '../../../core/http/types';
import { FakeTransport, stubAuth } from '../../../testing/fakes';
import { callAgentModel } from './index';
import { uniqueToolCalls } from './shared';
import type {
  AgentConversationMessage,
  AgentModelRequest,
  AgentModelResult,
  AgentToolCall,
  AgentTurnReplay,
} from './types';

/** Golden offline tests for the tool-aware agent model call, replaying captured provider responses. */

function run(response: unknown) {
  const transport = new FakeTransport(() => ({ status: 200, headers: {}, data: response }));
  return {
    transport,
    invoke: (req: AgentModelRequest) => callAgentModel(req, stubAuth(transport, 'apiKey'), new HttpClient()),
  };
}

/** A multi-turn buffer: user → assistant-with-tool-call → tool-result, one bound tool. */
function multiTurn(provider: AgentModelRequest['provider'], model: string): AgentModelRequest {
  return {
    provider,
    model,
    system: 'You are helpful.',
    messages: [
      { role: 'user', content: 'Weather in SF?' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'get_weather', input: { location: 'SF' } }],
      },
      { role: 'tool', toolCallId: 'call_1', content: '15 C' },
    ],
    tools: [
      {
        name: 'get_weather',
        description: 'Get the current weather for a given location.',
        parameters: {
          type: 'object',
          properties: { location: { type: 'string' } },
          required: ['location'],
        },
      },
    ],
    maxTokens: 1024,
  };
}

function body(req: NormalizedRequest): Record<string, unknown> {
  return req.body as Record<string, unknown>;
}

// ─── Anthropic (tool_use blocks + tool_result) ───

describe('callAgentModel — claude (Anthropic Messages tool use)', () => {
  it('parses a tool_use response to toolCalls[] with usage', async () => {
    // Captured from platform.claude.com …/build-with-claude/tool-use.
    const { invoke } = run({
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'text', text: 'Let me check.' },
        {
          type: 'tool_use',
          id: 'toolu_01A09q90qw90lq917835lq9',
          name: 'get_weather',
          input: { location: 'San Francisco, CA' },
        },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 472, output_tokens: 91 },
    });
    const out = await invoke(multiTurn('claude', 'claude-opus-4-8'));
    expect(out.text).toBe('Let me check.');
    expect(out.toolCalls).toEqual([
      { id: 'toolu_01A09q90qw90lq917835lq9', name: 'get_weather', input: { location: 'San Francisco, CA' } },
    ]);
    expect(out.usage).toEqual({ inputTokens: 472, outputTokens: 91, totalTokens: 563 });
  });

  it('parses a text-only response to { text } with no tool calls', async () => {
    const { invoke } = run({
      content: [{ type: 'text', text: 'It is 15 degrees and partly cloudy.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 510, output_tokens: 28 },
    });
    const out = await invoke(multiTurn('claude', 'claude-opus-4-8'));
    expect(out.text).toBe('It is 15 degrees and partly cloudy.');
    expect(out.toolCalls).toEqual([]);
  });

  it('serializes tools (input_schema) + the prior tool-result as a user tool_result turn', async () => {
    const { invoke, transport } = run({ content: [{ type: 'text', text: 'ok' }] });
    await invoke(multiTurn('claude', 'claude-opus-4-8'));
    const req = transport.requests[0]!;
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    const b = body(req);
    expect(b.max_tokens).toBe(1024);
    expect(b.system).toBe('You are helpful.');
    expect(b.tools).toEqual([
      {
        name: 'get_weather',
        description: 'Get the current weather for a given location.',
        input_schema: {
          type: 'object',
          properties: { location: { type: 'string' } },
          required: ['location'],
        },
      },
    ]);
    expect(b.messages).toEqual([
      { role: 'user', content: 'Weather in SF?' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { location: 'SF' } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '15 C' }] },
    ]);
  });

  it('defaults max_tokens to the most a call may ask for when the request omits it', async () => {
    const { invoke, transport } = run({ content: [{ type: 'text', text: 'ok' }] });
    const req: AgentModelRequest = { ...multiTurn('claude', 'claude-opus-4-8') };
    delete req.maxTokens;
    await invoke(req);
    expect(body(transport.requests[0]!).max_tokens).toBe(21_333);
  });
});

// ─── OpenAI (tools + tool_calls) ───

describe('callAgentModel — openai (Chat Completions tool calling)', () => {
  it('parses a tool_calls response (JSON-string arguments) to toolCalls[] with usage', async () => {
    // Captured from the OpenAI function-calling guide.
    const { invoke } = run({
      choices: [
        {
          message: {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_12345xyz',
                type: 'function',
                function: { name: 'get_horoscope', arguments: '{"sign":"Aquarius"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 },
    });
    const out = await invoke(multiTurn('openai', 'gpt-6-luna'));
    expect(out.toolCalls).toEqual([
      { id: 'call_12345xyz', name: 'get_horoscope', input: { sign: 'Aquarius' } },
    ]);
    expect(out.text).toBeUndefined();
    expect(out.usage).toEqual({ inputTokens: 150, outputTokens: 50, totalTokens: 200 });
  });

  it('parses a text response to { text }', async () => {
    const { invoke } = run({
      choices: [
        {
          message: { role: 'assistant', content: 'Next Tuesday you befriend an otter.' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
    });
    const out = await invoke(multiTurn('openai', 'gpt-6-luna'));
    expect(out.text).toBe('Next Tuesday you befriend an otter.');
    expect(out.toolCalls).toEqual([]);
  });

  it('serializes tools + the assistant tool_calls turn + the role:tool result', async () => {
    const { invoke, transport } = run({ choices: [{ message: { content: 'ok' } }] });
    await invoke(multiTurn('openai', 'gpt-6-luna'));
    const req = transport.requests[0]!;
    expect(req.url).toBe('https://api.openai.com/v1/chat/completions');
    const b = body(req);
    expect(b.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the current weather for a given location.',
          parameters: {
            type: 'object',
            properties: { location: { type: 'string' } },
            required: ['location'],
          },
        },
      },
    ]);
    expect(b.messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Weather in SF?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"location":"SF"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: '15 C' },
    ]);
    expect(b).toMatchObject({ max_completion_tokens: 1024, reasoning_effort: 'none' });
    expect(b).not.toHaveProperty('max_tokens');
  });
});

// ─── Mistral (tools + tool_calls, OpenAI-shaped) ───

describe('callAgentModel — mistral (Chat Completions tool calling)', () => {
  it('parses a tool_calls response to toolCalls[] with usage', async () => {
    // Captured from the Mistral function-calling docs.
    const { invoke } = run({
      choices: [
        {
          message: {
            role: 'assistant',
            tool_calls: [
              {
                id: 'D681PevKs',
                type: 'function',
                function: { name: 'retrieve_payment_status', arguments: '{"transaction_id": "T1001"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 94, completion_tokens: 30, total_tokens: 124 },
    });
    const out = await invoke(multiTurn('mistral', 'mistral-large-latest'));
    expect(out.toolCalls).toEqual([
      { id: 'D681PevKs', name: 'retrieve_payment_status', input: { transaction_id: 'T1001' } },
    ]);
    expect(out.usage).toEqual({ inputTokens: 94, outputTokens: 30, totalTokens: 124 });
  });

  it('POSTs the OpenAI-shaped body to the Mistral endpoint', async () => {
    const { invoke, transport } = run({ choices: [{ message: { content: 'ok' } }] });
    await invoke(multiTurn('mistral', 'mistral-large-latest'));
    const req = transport.requests[0]!;
    expect(req.url).toBe('https://api.mistral.ai/v1/chat/completions');
    const b = body(req);
    // Same tool + tool-result shape as OpenAI — the result carries the function name.
    expect(b.messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Weather in SF?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"location":"SF"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: '15 C' },
    ]);
  });
});

// ─── Gemini (functionDeclarations + functionCall) ───

describe('callAgentModel — gemini (generateContent function calling)', () => {
  it('parses a functionCall response to toolCalls[] (synthesized id) with usage', async () => {
    // Captured from the generateContent function-calling reference.
    const { invoke } = run({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ functionCall: { name: 'get_weather', args: { location: 'Boston' } } }],
          },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 45, totalTokenCount: 195 },
    });
    const out = await invoke(multiTurn('gemini', 'gemini-3.6-flash'));
    expect(out.toolCalls).toEqual([
      { id: 'get_weather_0', name: 'get_weather', input: { location: 'Boston' } },
    ]);
    expect(out.usage).toEqual({ inputTokens: 150, outputTokens: 45, totalTokens: 195 });
  });

  it('parses a text response to { text }', async () => {
    const { invoke } = run({
      candidates: [{ content: { role: 'model', parts: [{ text: 'The weather in Boston is sunny.' }] } }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10, totalTokenCount: 40 },
    });
    const out = await invoke(multiTurn('gemini', 'gemini-3.6-flash'));
    expect(out.text).toBe('The weather in Boston is sunny.');
    expect(out.toolCalls).toEqual([]);
  });

  it('serializes functionDeclarations + the functionCall/functionResponse turns (synthesized id → threaded by name, no id)', async () => {
    const { invoke, transport } = run({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
    });
    // Synthesized `name_index` call id — Gemini sent none, so no `id` rides the wire.
    const req: AgentModelRequest = {
      ...multiTurn('gemini', 'gemini-3.6-flash'),
      messages: [
        { role: 'user', content: 'Weather in SF?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'get_weather_0', name: 'get_weather', input: { location: 'SF' } }],
        },
        { role: 'tool', toolCallId: 'get_weather_0', content: '15 C' },
      ],
    };
    await invoke(req);
    const request = transport.requests[0]!;
    expect(request.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent',
    );
    const b = body(request);
    expect(b.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'Get the current weather for a given location.',
            parameters: {
              type: 'object',
              properties: { location: { type: 'string' } },
              required: ['location'],
            },
          },
        ],
      },
    ]);
    expect(b.systemInstruction).toEqual({ parts: [{ text: 'You are helpful.' }] });
    expect(b.generationConfig).toEqual({ maxOutputTokens: 1024 });
    expect(b.contents).toEqual([
      { role: 'user', parts: [{ text: 'Weather in SF?' }] },
      { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { location: 'SF' } } }] },
      {
        role: 'user',
        parts: [{ functionResponse: { name: 'get_weather', response: { result: '15 C' } } }],
      },
    ]);
  });

  it('preserves a real functionCall id and threads it back on both echoed call + result', async () => {
    // Two concurrent calls to the SAME function — only Gemini's own id can map each result to its call.
    const { invoke } = run({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [
              { functionCall: { id: 'fc_sf', name: 'get_weather', args: { location: 'SF' } } },
              { functionCall: { id: 'fc_nyc', name: 'get_weather', args: { location: 'NYC' } } },
            ],
          },
        },
      ],
    });
    const parseOut = await invoke(multiTurn('gemini', 'gemini-3.6-flash'));
    expect(parseOut.toolCalls).toEqual([
      { id: 'fc_sf', name: 'get_weather', input: { location: 'SF' } },
      { id: 'fc_nyc', name: 'get_weather', input: { location: 'NYC' } },
    ]);

    // Thread both results back: the id must ride the functionCall AND the functionResponse.
    const { invoke: invoke2, transport } = run({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    const req: AgentModelRequest = {
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      system: 'You are helpful.',
      messages: [
        { role: 'user', content: 'Weather in SF and NYC?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'fc_sf', name: 'get_weather', input: { location: 'SF' } },
            { id: 'fc_nyc', name: 'get_weather', input: { location: 'NYC' } },
          ],
        },
        { role: 'tool', toolCallId: 'fc_sf', content: '15 C' },
        { role: 'tool', toolCallId: 'fc_nyc', content: '9 C' },
      ],
      tools: multiTurn('gemini', 'gemini-3.6-flash').tools,
    };
    await invoke2(req);
    const b = body(transport.requests[0]!);
    expect(b.contents).toEqual([
      { role: 'user', parts: [{ text: 'Weather in SF and NYC?' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'fc_sf', name: 'get_weather', args: { location: 'SF' } } },
          { functionCall: { id: 'fc_nyc', name: 'get_weather', args: { location: 'NYC' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'fc_sf', name: 'get_weather', response: { result: '15 C' } } },
          { functionResponse: { id: 'fc_nyc', name: 'get_weather', response: { result: '9 C' } } },
        ],
      },
    ]);
  });

  it('strips JSON-Schema-only keys so any tool schema serializes to a valid Gemini Schema', async () => {
    // Gemini's Schema is an OpenAPI subset — `additionalProperties`/`$schema`/`$defs` 400 it.
    const { invoke, transport } = run({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    const req: AgentModelRequest = {
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      system: 'You are helpful.',
      messages: [{ role: 'user', content: 'Do it.' }],
      tools: [
        {
          name: 'call_workflow',
          description: 'Run a sub-workflow.',
          // The open/default tool schema (empty props + additionalProperties) → no-param function.
          parameters: {
            type: 'object',
            properties: {},
            additionalProperties: true,
            $schema: 'http://json-schema.org/draft-07/schema#',
          },
        },
        {
          name: 'search',
          description: 'Search.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              q: { type: 'string', description: 'query' },
              filters: {
                type: 'object',
                additionalProperties: true,
                properties: { tag: { type: 'string' } },
              },
              tags: {
                type: 'array',
                additionalItems: false,
                items: { type: 'string', additionalProperties: false },
              },
            },
            required: ['q'],
            $defs: { foo: { type: 'string' } },
          },
        },
      ],
      maxTokens: 1024,
    };
    await invoke(req);
    const b = body(transport.requests[0]!);
    expect(b.tools).toEqual([
      {
        functionDeclarations: [
          // Empty-properties object → emitted as a no-parameter function (no `parameters`).
          { name: 'call_workflow', description: 'Run a sub-workflow.' },
          {
            name: 'search',
            description: 'Search.',
            // additionalProperties/$defs/additionalItems stripped at every depth; structure kept.
            parameters: {
              type: 'object',
              properties: {
                q: { type: 'string', description: 'query' },
                filters: { type: 'object', properties: { tag: { type: 'string' } } },
                tags: { type: 'array', items: { type: 'string' } },
              },
              required: ['q'],
            },
          },
        ],
      },
    ]);
  });
});

// ─── tool-call ids are unique within a turn (the engine keys each tool step by `<round>:tool:<id>`) ───

interface WireCall {
  id?: string;
  location: string;
}

const withId = (call: WireCall): { id?: string } => (call.id === undefined ? {} : { id: call.id });

function claudeTurn(calls: WireCall[]): unknown {
  return {
    content: calls.map((call) => ({
      type: 'tool_use',
      ...withId(call),
      name: 'get_weather',
      input: { location: call.location },
    })),
  };
}

function chatTurn(calls: WireCall[]): unknown {
  return {
    choices: [
      {
        message: {
          role: 'assistant',
          tool_calls: calls.map((call) => ({
            ...withId(call),
            type: 'function',
            function: { name: 'get_weather', arguments: JSON.stringify({ location: call.location }) },
          })),
        },
      },
    ],
  };
}

function geminiTurn(calls: WireCall[]): unknown {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: calls.map((call) => ({
            functionCall: { ...withId(call), name: 'get_weather', args: { location: call.location } },
          })),
        },
      },
    ],
  };
}

async function roundTrip(
  provider: AgentModelRequest['provider'],
  model: string,
  turns: unknown[],
  ok: unknown,
): Promise<Record<string, unknown>> {
  const messages: AgentConversationMessage[] = [{ role: 'user', content: 'Weather in SF and NYC?' }];
  for (const turn of turns) {
    const { toolCalls } = await run(turn).invoke(multiTurn(provider, model));
    messages.push(
      { role: 'assistant', content: '', toolCalls },
      ...toolCalls.map((call) => ({
        role: 'tool' as const,
        toolCallId: call.id,
        content: `weather in ${(call.input as { location: string }).location}`,
      })),
    );
  }
  return sentBody(provider, model, messages, ok);
}

const ids = (calls: AgentToolCall[]): string[] => calls.map((call) => call.id);

// One turn as recorded before ids were unique: ids may repeat, no `providerId`, results in call order.
function legacyTurn(calls: AgentToolCall[]): AgentConversationMessage[] {
  return [
    { role: 'user', content: 'Weather in SF and NYC?' },
    { role: 'assistant', content: '', toolCalls: calls },
    ...calls.map((call, index) => ({
      role: 'tool' as const,
      toolCallId: call.id,
      content: `result ${index}`,
    })),
  ];
}

async function sentBody(
  provider: AgentModelRequest['provider'],
  model: string,
  messages: AgentConversationMessage[],
  ok: unknown,
): Promise<Record<string, unknown>> {
  const { invoke, transport } = run(ok);
  await invoke({ ...multiTurn(provider, model), messages });
  return body(transport.requests[0]!);
}

describe('uniqueToolCalls — every response of up to four calls over ids that collide with their own suffixes', () => {
  const alphabet = ['A', 'A_1', 'A_2', 'A_1_1', 'A_1_2'];
  const responses = (length: number): string[][] =>
    length === 0 ? [[]] : responses(length - 1).flatMap((head) => alphabet.map((id) => [...head, id]));

  it('keeps each first holder, and moves each repeat onto an id no call in the response was issued', () => {
    const broken = [1, 2, 3, 4].flatMap(responses).filter((issued) => {
      const calls = uniqueToolCalls(issued.map((id) => ({ id, issued: id, name: 'n', input: {} })));
      return (
        new Set(ids(calls)).size !== calls.length ||
        calls.some((call, index) => {
          const id = issued[index] ?? '';
          return issued.indexOf(id) === index
            ? call.id !== id || 'providerId' in call
            : issued.includes(call.id) || call.providerId !== id;
        })
      );
    });
    expect(broken).toEqual([]);
  });
});

describe('callAgentModel — claude tool-call ids are unique within a turn', () => {
  const claude = (calls: WireCall[]) => run(claudeTurn(calls)).invoke(multiTurn('claude', 'claude-opus-4-8'));

  it('suffixes a repeated tool_use id by call index, deterministically', async () => {
    const turn = [
      { id: 'toolu_A', location: 'SF' },
      { id: 'toolu_A', location: 'NYC' },
    ];
    const out = await claude(turn);
    expect(out.toolCalls).toStrictEqual([
      { id: 'toolu_A', name: 'get_weather', input: { location: 'SF' } },
      { id: 'toolu_A_1', name: 'get_weather', input: { location: 'NYC' }, providerId: 'toolu_A' },
    ]);
    expect((await claude(turn)).toolCalls).toStrictEqual(out.toolCalls);
  });

  it('keeps the name fallback for the first id-less call and suffixes the next', async () => {
    const out = await claude([{ location: 'SF' }, { location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'get_weather', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' }, providerId: null },
    ]);
  });

  it('suffixes a real id that equals the name fallback of an earlier call', async () => {
    const out = await claude([{ location: 'SF' }, { id: 'get_weather', location: 'NYC' }]);
    expect(ids(out.toolCalls)).toEqual(['get_weather', 'get_weather_1']);
    expect(out.toolCalls[1]!.providerId).toBe('get_weather');
  });

  it('suffixes the name fallback of a later call that equals an earlier real id', async () => {
    const out = await claude([{ id: 'get_weather', location: 'SF' }, { location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'get_weather', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' }, providerId: null },
    ]);
  });

  it('leaves an already-unique response byte-for-byte unchanged', async () => {
    const out = await claude([
      { id: 'toolu_A', location: 'SF' },
      { id: 'toolu_B', location: 'NYC' },
    ]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'toolu_A', name: 'get_weather', input: { location: 'SF' } },
      { id: 'toolu_B', name: 'get_weather', input: { location: 'NYC' } },
    ]);
  });

  it('sends the de-duplicated ids back on tool_use and tool_result, each result on its own call', async () => {
    const b = await roundTrip(
      'claude',
      'claude-opus-4-8',
      [
        claudeTurn([
          { id: 'toolu_A', location: 'SF' },
          { id: 'toolu_A', location: 'NYC' },
        ]),
      ],
      { content: [{ type: 'text', text: 'ok' }] },
    );
    expect(b.messages).toEqual([
      { role: 'user', content: 'Weather in SF and NYC?' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_A', name: 'get_weather', input: { location: 'SF' } },
          { type: 'tool_use', id: 'toolu_A_1', name: 'get_weather', input: { location: 'NYC' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_A', content: 'weather in SF' },
          { type: 'tool_result', tool_use_id: 'toolu_A_1', content: 'weather in NYC' },
        ],
      },
    ]);
  });
});

describe.each([
  ['openai', 'gpt-6-luna'],
  ['mistral', 'mistral-large-latest'],
] as const)('callAgentModel — %s tool-call ids are unique within a turn', (provider, model) => {
  const chat = (calls: WireCall[]) => run(chatTurn(calls)).invoke(multiTurn(provider, model));

  it('suffixes a repeated tool_calls id by call index, deterministically', async () => {
    const turn = [
      { id: 'call_A', location: 'SF' },
      { id: 'call_A', location: 'NYC' },
    ];
    const out = await chat(turn);
    expect(out.toolCalls).toStrictEqual([
      { id: 'call_A', name: 'get_weather', input: { location: 'SF' } },
      { id: 'call_A_1', name: 'get_weather', input: { location: 'NYC' }, providerId: 'call_A' },
    ]);
    expect((await chat(turn)).toolCalls).toStrictEqual(out.toolCalls);
  });

  it('keeps the name fallback for the first id-less call and suffixes the next', async () => {
    const out = await chat([{ location: 'SF' }, { location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'get_weather', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' }, providerId: null },
    ]);
  });

  it('suffixes a real id that equals the name fallback of an earlier call', async () => {
    const out = await chat([{ location: 'SF' }, { id: 'get_weather', location: 'NYC' }]);
    expect(ids(out.toolCalls)).toEqual(['get_weather', 'get_weather_1']);
    expect(out.toolCalls[1]!.providerId).toBe('get_weather');
  });

  it('suffixes the name fallback of a later call that equals an earlier real id', async () => {
    const out = await chat([{ id: 'get_weather', location: 'SF' }, { location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'get_weather', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' }, providerId: null },
    ]);
  });

  it('never suffixes onto an id a later call was issued', async () => {
    const out = await chat([
      { id: 'call_A', location: 'SF' },
      { id: 'call_A', location: 'NYC' },
      { id: 'call_A_1', location: 'LA' },
    ]);
    expect(ids(out.toolCalls)).toEqual(['call_A', 'call_A_1_1', 'call_A_1']);
    expect(out.toolCalls[2]).not.toHaveProperty('providerId');
  });

  it('keeps extending a suffix until it is free of every issued id', async () => {
    const out = await chat([
      { id: 'call_A', location: 'SF' },
      { id: 'call_A', location: 'NYC' },
      { id: 'call_A_1', location: 'LA' },
      { id: 'call_A_1_1', location: 'SEA' },
    ]);
    expect(ids(out.toolCalls)).toEqual(['call_A', 'call_A_1_1_1', 'call_A_1', 'call_A_1_1']);
    expect(out.toolCalls[1]!.providerId).toBe('call_A');
    expect(out.toolCalls[3]).not.toHaveProperty('providerId');
  });

  it('leaves an already-unique response byte-for-byte unchanged', async () => {
    const out = await chat([
      { id: 'call_A', location: 'SF' },
      { id: 'call_B', location: 'NYC' },
    ]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'call_A', name: 'get_weather', input: { location: 'SF' } },
      { id: 'call_B', name: 'get_weather', input: { location: 'NYC' } },
    ]);
  });

  it('sends the de-duplicated ids back on tool_calls and tool_call_id, each result on its own call', async () => {
    const b = await roundTrip(
      provider,
      model,
      [
        chatTurn([
          { id: 'call_A', location: 'SF' },
          { id: 'call_A', location: 'NYC' },
        ]),
      ],
      { choices: [{ message: { content: 'ok' } }] },
    );
    expect(b.messages).toEqual([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Weather in SF and NYC?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_A',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"location":"SF"}' },
          },
          {
            id: 'call_A_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"location":"NYC"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_A', name: 'get_weather', content: 'weather in SF' },
      { role: 'tool', tool_call_id: 'call_A_1', name: 'get_weather', content: 'weather in NYC' },
    ]);
  });

  const resultNames = async (messages: AgentConversationMessage[]): Promise<(string | undefined)[]> => {
    const b = await sentBody(provider, model, messages, { choices: [{ message: { content: 'ok' } }] });
    return (b.messages as { role: string; name?: string }[])
      .filter((message) => message.role === 'tool')
      .map((message) => message.name);
  };

  it('names each result after the call it answers in its own turn, though ids repeat across turns', async () => {
    const names = await resultNames([
      { role: 'user', content: 'Weather in SF, then the time there?' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'get_weather', input: {} }] },
      { role: 'tool', toolCallId: 'call_1', content: '15 C' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'get_time', input: {} }] },
      { role: 'tool', toolCallId: 'call_1', content: '9 AM' },
    ]);
    expect(names).toEqual(['get_weather', 'get_time']);
  });

  it('names each result after the call at its own position when a turn recorded before unique ids repeats an id', async () => {
    const names = await resultNames(
      legacyTurn([
        { id: 'call_0', name: 'get_weather', input: {} },
        { id: 'call_0', name: 'get_time', input: {} },
      ]),
    );
    expect(names).toEqual(['get_weather', 'get_time']);
  });
});

describe('callAgentModel — gemini tool-call ids are unique within a turn', () => {
  const gemini = (calls: WireCall[]) =>
    run(geminiTurn(calls)).invoke(multiTurn('gemini', 'gemini-3.6-flash'));
  const ok = { candidates: [{ content: { parts: [{ text: 'ok' }] } }] };
  const geminiTrip = (...turns: WireCall[][]) =>
    roundTrip('gemini', 'gemini-3.6-flash', turns.map(geminiTurn), ok);
  const wireIds = (b: Record<string, unknown>): (string | undefined)[][] =>
    (b.contents as { parts: Record<string, { id?: string }>[] }[])
      .slice(1)
      .map((content) => content.parts.map((part) => Object.values(part)[0]?.id));

  it('suffixes a repeated functionCall id by call index, deterministically', async () => {
    const turn = [
      { id: 'fc_A', location: 'SF' },
      { id: 'fc_A', location: 'NYC' },
    ];
    const out = await gemini(turn);
    expect(out.toolCalls).toStrictEqual([
      { id: 'fc_A', name: 'get_weather', input: { location: 'SF' } },
      { id: 'fc_A_1', name: 'get_weather', input: { location: 'NYC' }, providerId: 'fc_A' },
    ]);
    expect((await gemini(turn)).toolCalls).toStrictEqual(out.toolCalls);
  });

  it('keeps synthesizing by index for same-name calls with no id', async () => {
    const out = await gemini([{ location: 'SF' }, { location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'get_weather_0', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' } },
    ]);
  });

  it('suffixes a real id that equals the synthesized id of an earlier call', async () => {
    const out = await gemini([{ location: 'SF' }, { id: 'get_weather_0', location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'get_weather_0', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_0_1', name: 'get_weather', input: { location: 'NYC' }, providerId: 'get_weather_0' },
    ]);
  });

  it('suffixes a synthesized id that equals the real id of an earlier call', async () => {
    const out = await gemini([{ id: 'get_weather_1', location: 'SF' }, { location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1_1', name: 'get_weather', input: { location: 'NYC' }, providerId: null },
    ]);
  });

  it('leaves an already-unique response byte-for-byte unchanged', async () => {
    const out = await gemini([{ id: 'fc_A', location: 'SF' }, { location: 'NYC' }]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'fc_A', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' } },
    ]);
  });

  it('marks an issued id that equals its own synthesized slot as issued', async () => {
    const out = await gemini([
      { id: 'fc_A', location: 'SF' },
      { id: 'get_weather_1', location: 'NYC' },
    ]);
    expect(out.toolCalls).toStrictEqual([
      { id: 'fc_A', name: 'get_weather', input: { location: 'SF' } },
      { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' }, providerId: 'get_weather_1' },
    ]);
  });

  it.each([
    ['alone', [{ id: 'get_weather_1' }], ['fc_A', 'get_weather_1']],
    [
      'repeated',
      [{ id: 'get_weather_1' }, { id: 'get_weather_1' }],
      ['fc_A', 'get_weather_1', 'get_weather_1'],
    ],
    ['after a synthesized twin', [{}, { id: 'get_weather_1' }], ['fc_A', undefined, 'get_weather_1']],
  ])(
    'sends back exactly the ids Gemini issued when one equals its own synthesized slot (%s)',
    async (_, rest: { id?: string }[], sent: (string | undefined)[]) => {
      const calls = [{ id: 'fc_A' }, ...rest].map((call, index) => ({ ...call, location: `L${index}` }));
      expect(wireIds(await geminiTrip(calls))).toEqual([sent, sent]);
    },
  );

  it('sends back each turn its own issued ids, though a synthesized id repeats an issued one across turns', async () => {
    const b = await geminiTrip(
      [{ location: 'SF' }],
      [
        { id: 'fc_C', location: 'LA' },
        { id: 'get_weather_0', location: 'NYC' },
      ],
      [{ location: 'SEA' }],
    );
    expect(wireIds(b)).toEqual([
      [undefined],
      [undefined],
      ['fc_C', 'get_weather_0'],
      ['fc_C', 'get_weather_0'],
      [undefined],
      [undefined],
    ]);
  });

  it('sends back only the ids Gemini issued: a repeated id goes back as issued, on call and result', async () => {
    const b = await geminiTrip([
      { id: 'fc_A', location: 'SF' },
      { id: 'fc_A', location: 'NYC' },
    ]);
    expect(JSON.stringify(b)).not.toContain('fc_A_1');
    expect(b.contents).toEqual([
      { role: 'user', parts: [{ text: 'Weather in SF and NYC?' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'fc_A', name: 'get_weather', args: { location: 'SF' } } },
          { functionCall: { id: 'fc_A', name: 'get_weather', args: { location: 'NYC' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'fc_A', name: 'get_weather', response: { result: 'weather in SF' } } },
          { functionResponse: { id: 'fc_A', name: 'get_weather', response: { result: 'weather in NYC' } } },
        ],
      },
    ]);
  });

  it('sends back a real id that collided with a synthesized one, and no id for the synthesized call', async () => {
    const b = await geminiTrip([{ location: 'SF' }, { id: 'get_weather_0', location: 'NYC' }]);
    expect(b.contents).toEqual([
      { role: 'user', parts: [{ text: 'Weather in SF and NYC?' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'get_weather', args: { location: 'SF' } } },
          { functionCall: { id: 'get_weather_0', name: 'get_weather', args: { location: 'NYC' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'get_weather', response: { result: 'weather in SF' } } },
          {
            functionResponse: {
              id: 'get_weather_0',
              name: 'get_weather',
              response: { result: 'weather in NYC' },
            },
          },
        ],
      },
    ]);
  });

  it('never sends a suffixed synthesized id as if Gemini had issued it', async () => {
    const b = await geminiTrip([{ id: 'get_weather_1', location: 'SF' }, { location: 'NYC' }]);
    expect(b.contents).toEqual([
      { role: 'user', parts: [{ text: 'Weather in SF and NYC?' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'get_weather_1', name: 'get_weather', args: { location: 'SF' } } },
          { functionCall: { name: 'get_weather', args: { location: 'NYC' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'get_weather_1',
              name: 'get_weather',
              response: { result: 'weather in SF' },
            },
          },
          { functionResponse: { name: 'get_weather', response: { result: 'weather in NYC' } } },
        ],
      },
    ]);
  });

  const geminiSent = (messages: AgentConversationMessage[]) =>
    sentBody('gemini', 'gemini-3.6-flash', messages, ok);

  it('answers each call in order, by name and by id, when a turn recorded before unique ids repeats an issued id', async () => {
    const b = await geminiSent(
      legacyTurn([
        { id: 'fc_1', name: 'get_weather', input: {} },
        { id: 'fc_1', name: 'get_time', input: {} },
      ]),
    );
    expect((b.contents as unknown[]).slice(1)).toEqual([
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'fc_1', name: 'get_weather', args: {} } },
          { functionCall: { id: 'fc_1', name: 'get_time', args: {} } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'fc_1', name: 'get_weather', response: { result: 'result 0' } } },
          { functionResponse: { id: 'fc_1', name: 'get_time', response: { result: 'result 1' } } },
        ],
      },
    ]);
  });

  it('pairs each functionResponse id with its functionCall when a turn recorded before unique ids gave a synthesized id an issued twin', async () => {
    const b = await geminiSent(
      legacyTurn([
        { id: 'get_weather_1', name: 'get_weather', input: { location: 'SF' } },
        { id: 'get_weather_1', name: 'get_weather', input: { location: 'NYC' } },
      ]),
    );
    expect(wireIds(b)).toEqual([
      ['get_weather_1', undefined],
      ['get_weather_1', undefined],
    ]);
  });
});

// ─── reasoning state: a turn that carries it goes back exactly as the provider returned it ───

type Part = Record<string, unknown>;
type Echoing = 'gemini' | 'claude';

const ECHO_MODEL: Record<Echoing, string> = { gemini: 'gemini-3.6-flash', claude: 'claude-sonnet-5' };
const ECHO_OK: Record<Echoing, unknown> = {
  gemini: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
  claude: { content: [{ type: 'text', text: 'ok' }] },
};
const CHAT_OK = { choices: [{ message: { content: 'ok' } }] };
const okFor = (provider: AgentModelRequest['provider']): unknown =>
  provider === 'gemini' || provider === 'claude' ? ECHO_OK[provider] : CHAT_OK;

const geminiParts = (parts: Part[]) => ({ candidates: [{ content: { role: 'model', parts } }] });
const claudeBlocks = (content: Part[]) => ({
  id: 'msg_01',
  type: 'message',
  role: 'assistant',
  content,
  stop_reason: 'tool_use',
});
const fnCall = (location: string, id?: string, extra: Part = {}): Part => ({
  functionCall: { ...(id === undefined ? {} : { id }), name: 'get_weather', args: { location } },
  ...extra,
});
const toolUse = (id: string, location: string): Part => ({
  type: 'tool_use',
  id,
  name: 'get_weather',
  input: { location },
});
const thinking = (signature: string, text = ''): Part => ({ type: 'thinking', thinking: text, signature });

const rawGemini = (response: unknown): Part[] =>
  (response as { candidates: { content: { parts: Part[] } }[] }).candidates[0]!.content.parts;
const rawClaude = (response: unknown): Part[] => (response as { content: Part[] }).content;

const parseTurn = (provider: Echoing, response: unknown) =>
  run(response).invoke(multiTurn(provider, ECHO_MODEL[provider]));

async function recordTurns(provider: Echoing, responses: unknown[]): Promise<AgentConversationMessage[]> {
  const messages: AgentConversationMessage[] = [{ role: 'user', content: 'Weather in Paris and Tokyo?' }];
  for (const response of responses) {
    // Round-tripped through JSON, as a durable step records the turn.
    const turn = JSON.parse(JSON.stringify(await parseTurn(provider, response))) as AgentModelResult;
    messages.push(
      {
        role: 'assistant',
        content: turn.text ?? '',
        toolCalls: turn.toolCalls,
        ...(turn.replay ? { replay: turn.replay } : {}),
      },
      ...turn.toolCalls.map((call) => ({
        role: 'tool' as const,
        toolCallId: call.id,
        content: `result for ${call.id}`,
      })),
    );
  }
  return messages;
}

const echoTrip = async (provider: Echoing, responses: unknown[]): Promise<Record<string, unknown>> =>
  sentBody(provider, ECHO_MODEL[provider], await recordTurns(provider, responses), ECHO_OK[provider]);

const callRef = (call: Part | undefined): Part => ({
  ...(call && 'id' in call ? { id: call.id } : {}),
  name: call?.name,
});

function expectGeminiEcho(b: Record<string, unknown>, responses: unknown[]): void {
  const contents = b.contents as { role: string; parts: Part[] }[];
  const sent = contents.filter((content) => content.role === 'model');
  expect(JSON.stringify(sent)).toBe(
    JSON.stringify(responses.map((response) => ({ role: 'model', parts: rawGemini(response) }))),
  );
  contents.forEach((content, at) => {
    if (content.role !== 'model') return;
    const calls = content.parts
      .filter((part) => part.functionCall)
      .map((part) => callRef(part.functionCall as Part));
    const answers = (contents[at + 1]?.parts ?? []).map((part) => callRef(part.functionResponse as Part));
    expect(calls.length).toBeGreaterThan(0);
    expect(answers).toStrictEqual(calls);
  });
}

function expectClaudeEcho(b: Record<string, unknown>, responses: unknown[]): void {
  const messages = b.messages as { role: string; content: Part[] }[];
  const sent = messages.filter((message) => message.role === 'assistant');
  expect(JSON.stringify(sent)).toBe(
    JSON.stringify(responses.map((response) => ({ role: 'assistant', content: rawClaude(response) }))),
  );
  messages.forEach((message, at) => {
    if (message.role !== 'assistant') return;
    const uses = message.content.filter((block) => block.type === 'tool_use').map((block) => block.id);
    const results = (messages[at + 1]?.content ?? []).map((block) => block.tool_use_id);
    expect(uses.length).toBeGreaterThan(0);
    expect(results).toStrictEqual(uses);
  });
}

describe('callAgentModel — gemini thought signatures go back in the exact part they came in', () => {
  it('parallel calls: the one signature on the first call goes back there, both calls answered by issued id', async () => {
    const response = geminiParts([
      fnCall('Paris', 'fc_p', { thoughtSignature: 'SIG_A' }),
      fnCall('Tokyo', 'fc_t'),
    ]);
    expect(await parseTurn('gemini', response)).toStrictEqual({
      model: ECHO_MODEL.gemini,
      toolCalls: [
        { id: 'fc_p', name: 'get_weather', input: { location: 'Paris' } },
        { id: 'fc_t', name: 'get_weather', input: { location: 'Tokyo' } },
      ],
      replay: { provider: 'gemini', content: rawGemini(response) },
    });
    expectGeminiEcho(await echoTrip('gemini', [response]), [response]);
  });

  it("two sequential steps: each step's signed turn goes back, each answered before the next", async () => {
    const steps = [
      geminiParts([fnCall('Paris', 'fc_1', { thoughtSignature: 'SIG_1' })]),
      geminiParts([fnCall('Tokyo', 'fc_2', { thoughtSignature: 'SIG_2' })]),
    ];
    const b = await echoTrip('gemini', steps);
    expect((b.contents as { role: string }[]).map((content) => content.role)).toEqual([
      'user',
      'model',
      'user',
      'model',
      'user',
    ]);
    expectGeminiEcho(b, steps);
  });

  it.each([
    ['ahead of', [{ text: 'Let me check.' }, fnCall('Paris', 'fc_p', { thoughtSignature: 'SIG_T' })]],
    ['after', [fnCall('Paris', 'fc_p', { thoughtSignature: 'SIG_T' }), { text: 'Let me check.' }]],
  ])('text + functionCall: the text stays its own part, %s the signed call', async (_, parts: Part[]) => {
    const response = geminiParts(parts);
    const turn = await parseTurn('gemini', response);
    expect(turn.text).toBe('Let me check.');
    expect(turn.toolCalls).toStrictEqual([{ id: 'fc_p', name: 'get_weather', input: { location: 'Paris' } }]);
    expectGeminiEcho(await echoTrip('gemini', [response]), [response]);
  });

  it('a signed empty text part goes back, not dropped', async () => {
    const response = geminiParts([
      fnCall('Paris', 'fc_p', { thoughtSignature: 'SIG_A' }),
      { text: '', thoughtSignature: 'SIG_TAIL' },
    ]);
    expect((await parseTurn('gemini', response)).replay).toStrictEqual({
      provider: 'gemini',
      content: rawGemini(response),
    });
    expectGeminiEcho(await echoTrip('gemini', [response]), [response]);
  });

  it('Gemini 2.5: a signature on a leading text part goes back, and an id-less call is answered by name', async () => {
    const response = geminiParts([{ text: 'Checking Paris.', thoughtSignature: 'SIG_25' }, fnCall('Paris')]);
    expect((await parseTurn('gemini', response)).toolCalls).toStrictEqual([
      { id: 'get_weather_0', name: 'get_weather', input: { location: 'Paris' } },
    ]);
    expectGeminiEcho(await echoTrip('gemini', [response]), [response]);
  });

  it('a repeated issued id goes back as issued, on the signed call and on both results', async () => {
    const response = geminiParts([
      fnCall('Paris', 'fc_A', { thoughtSignature: 'SIG_A' }),
      fnCall('Tokyo', 'fc_A'),
    ]);
    expect((await parseTurn('gemini', response)).toolCalls).toStrictEqual([
      { id: 'fc_A', name: 'get_weather', input: { location: 'Paris' } },
      { id: 'fc_A_1', name: 'get_weather', input: { location: 'Tokyo' }, providerId: 'fc_A' },
    ]);
    expectGeminiEcho(await echoTrip('gemini', [response]), [response]);
  });
});

describe('callAgentModel — claude thinking blocks go back unmodified', () => {
  it('thinking + text + tool_use: the content goes back as returned, its result answers the tool_use id', async () => {
    const response = claudeBlocks([
      thinking('SIG_T'),
      { type: 'text', text: 'Let me check.' },
      toolUse('toolu_p', 'Paris'),
    ]);
    expect(await parseTurn('claude', response)).toStrictEqual({
      model: ECHO_MODEL.claude,
      text: 'Let me check.',
      toolCalls: [{ id: 'toolu_p', name: 'get_weather', input: { location: 'Paris' } }],
      replay: { provider: 'claude', content: rawClaude(response) },
    });
    expectClaudeEcho(await echoTrip('claude', [response]), [response]);
  });

  it('redacted_thinking: goes back with its data, never filtered out', async () => {
    const response = claudeBlocks([
      { type: 'redacted_thinking', data: 'ENCRYPTED' },
      toolUse('toolu_r', 'Paris'),
    ]);
    expect((await parseTurn('claude', response)).replay).toStrictEqual({
      provider: 'claude',
      content: rawClaude(response),
    });
    expectClaudeEcho(await echoTrip('claude', [response]), [response]);
  });

  it('interleaved: thinking between parallel tool_use blocks keeps its place', async () => {
    const response = claudeBlocks([
      thinking('SIG_1', 'Both cities, one call each.'),
      toolUse('toolu_a', 'Paris'),
      thinking('SIG_2'),
      toolUse('toolu_b', 'Tokyo'),
    ]);
    expect((await parseTurn('claude', response)).toolCalls.map((call) => call.id)).toEqual([
      'toolu_a',
      'toolu_b',
    ]);
    expectClaudeEcho(await echoTrip('claude', [response]), [response]);
  });

  it('two sequential steps: each thinking turn goes back, each answered before the next', async () => {
    const steps = [
      claudeBlocks([thinking('SIG_1'), toolUse('toolu_1', 'Paris')]),
      claudeBlocks([thinking('SIG_2'), toolUse('toolu_2', 'Tokyo')]),
    ];
    expectClaudeEcho(await echoTrip('claude', steps), steps);
  });

  it.each([
    [
      'a leading text block',
      [{ type: 'text', text: 'Checking.' }, thinking('SIG_P', 'Paris first.'), toolUse('toolu_p', 'Paris')],
    ],
    ['an earlier tool_use', [toolUse('toolu_a', 'Paris'), thinking('SIG_B'), toolUse('toolu_b', 'Tokyo')]],
  ])(
    'a progress-update thinking block after %s still sends the turn back as returned',
    async (_, blocks: Part[]) => {
      const response = claudeBlocks(blocks);
      expect((await parseTurn('claude', response)).replay).toStrictEqual({
        provider: 'claude',
        content: rawClaude(response),
      });
      expectClaudeEcho(await echoTrip('claude', [response]), [response]);
    },
  );
});

describe('callAgentModel — a final answer that carries reasoning state keeps it', () => {
  const geminiFinal = geminiParts([{ text: 'Go to Paris.', thoughtSignature: 'SIG_F' }]);
  const claudeFinal = {
    ...claudeBlocks([thinking('SIG_F'), { type: 'text', text: 'Go to Paris.' }]),
    stop_reason: 'end_turn',
  };

  it.each([
    ['gemini', geminiFinal, rawGemini(geminiFinal), { role: 'model', parts: rawGemini(geminiFinal) }],
    ['claude', claudeFinal, rawClaude(claudeFinal), { role: 'assistant', content: rawClaude(claudeFinal) }],
  ] as const)(
    '%s: a text-only turn records its replay and goes back as returned',
    async (provider, response, raw, sent) => {
      expect(await parseTurn(provider, response)).toStrictEqual({
        model: ECHO_MODEL[provider],
        text: 'Go to Paris.',
        toolCalls: [],
        replay: { provider, content: raw },
      });
      const b = await echoTrip(provider, [response]);
      const turns = (provider === 'gemini' ? b.contents : b.messages) as unknown[];
      expect(JSON.stringify(turns[turns.length - 1])).toBe(JSON.stringify(sent));
    },
  );
});

describe('callAgentModel — a reasoning-free turn parses and goes back byte-for-byte as in v0.2.2', () => {
  const weatherTool = {
    name: 'get_weather',
    description: 'Get the current weather for a given location.',
  };
  const locationSchema = {
    type: 'object',
    properties: { location: { type: 'string' } },
    required: ['location'],
  };
  const parsed = (paris: string, tokyo: string) => ({
    text: 'Checking both.',
    toolCalls: [
      { id: paris, name: 'get_weather', input: { location: 'Paris' } },
      { id: tokyo, name: 'get_weather', input: { location: 'Tokyo' } },
    ],
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
  });
  const CLAUDE_V022 = {
    parsed: parsed('toolu_p', 'toolu_t'),
    body: {
      model: 'claude-sonnet-5',
      max_tokens: 1024,
      system: 'You are helpful.',
      tools: [{ ...weatherTool, input_schema: locationSchema }],
      messages: [
        { role: 'user', content: 'Weather in Paris and Tokyo?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking both.' },
            { type: 'tool_use', id: 'toolu_p', name: 'get_weather', input: { location: 'Paris' } },
            { type: 'tool_use', id: 'toolu_t', name: 'get_weather', input: { location: 'Tokyo' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_p', content: 'result for toolu_p' },
            { type: 'tool_result', tool_use_id: 'toolu_t', content: 'result for toolu_t' },
          ],
        },
      ],
    },
  };
  const GEMINI_V022 = {
    parsed: parsed('fc_p', 'get_weather_1'),
    body: {
      contents: [
        { role: 'user', parts: [{ text: 'Weather in Paris and Tokyo?' }] },
        {
          role: 'model',
          parts: [
            { text: 'Checking both.' },
            { functionCall: { name: 'get_weather', args: { location: 'Paris' }, id: 'fc_p' } },
            { functionCall: { name: 'get_weather', args: { location: 'Tokyo' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: { name: 'get_weather', response: { result: 'result for fc_p' }, id: 'fc_p' },
            },
            { functionResponse: { name: 'get_weather', response: { result: 'result for get_weather_1' } } },
          ],
        },
      ],
      tools: [{ functionDeclarations: [{ ...weatherTool, parameters: locationSchema }] }],
      systemInstruction: { parts: [{ text: 'You are helpful.' }] },
      generationConfig: { maxOutputTokens: 1024 },
    },
  };
  const claudePlain = {
    ...claudeBlocks([
      { type: 'text', text: 'Checking both.' },
      toolUse('toolu_p', 'Paris'),
      toolUse('toolu_t', 'Tokyo'),
    ]),
    usage: { input_tokens: 10, output_tokens: 20 },
  };
  const geminiPlain = (signature: Part) => ({
    ...geminiParts([{ text: 'Checking both.' }, fnCall('Paris', 'fc_p', signature), fnCall('Tokyo')]),
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
  });

  it.each([
    ['claude', 'text + tool_use', claudePlain, CLAUDE_V022],
    ['gemini', 'text + functionCall', geminiPlain({}), GEMINI_V022],
    ['gemini', 'an empty thoughtSignature', geminiPlain({ thoughtSignature: '' }), GEMINI_V022],
  ] as const)(
    '%s, %s: no `replay` key, the same parse and the same next body',
    async (provider, _, response, golden) => {
      const { model, ...turn } = await parseTurn(provider, response);
      expect(model).toBe(ECHO_MODEL[provider]);
      expect(turn).not.toHaveProperty('replay');
      expect(JSON.stringify({ parsed: turn, body: await echoTrip(provider, [response]) })).toBe(
        JSON.stringify(golden),
      );
    },
  );
});

describe('callAgentModel — a replay is written back only by the provider that returned it', () => {
  const calls: AgentToolCall[] = [{ id: 'call_1', name: 'get_weather', input: { location: 'SF' } }];
  const replays: Record<Echoing, AgentTurnReplay> = {
    gemini: {
      provider: 'gemini',
      content: [fnCall('SF', 'call_1', { thoughtSignature: 'SIG_G' })] as JsonValue,
    },
    claude: { provider: 'claude', content: [thinking('SIG_C'), toolUse('call_1', 'SF')] as JsonValue },
  };
  const buffer = (replay?: AgentTurnReplay): AgentConversationMessage[] => [
    { role: 'user', content: 'Weather in SF?' },
    { role: 'assistant', content: '', toolCalls: calls, ...(replay ? { replay } : {}) },
    { role: 'tool', toolCallId: 'call_1', content: '15 C' },
  ];

  it.each([
    ['gemini', 'claude'],
    ['claude', 'gemini'],
    ['openai', 'claude'],
    ['openai', 'gemini'],
    ['mistral', 'claude'],
    ['mistral', 'gemini'],
  ] as const)('%s writes a %s replay as if it were absent', async (provider, from) => {
    const foreign = await sentBody(provider, 'model-x', buffer(replays[from]), okFor(provider));
    expect(foreign).toStrictEqual(await sentBody(provider, 'model-x', buffer(), okFor(provider)));
  });
});

// ─── tool choice: the max-steps close-out keeps the tools and forbids calling them ───

async function requestBody(req: AgentModelRequest): Promise<Record<string, unknown>> {
  const { invoke, transport } = run(okFor(req.provider));
  await invoke(req);
  return body(transport.requests[0]!);
}

describe('callAgentModel — a tool choice goes out in the shape each provider takes, only when tools are bound', () => {
  it.each([
    ['claude', 'none', { tool_choice: { type: 'none' } }],
    ['claude', 'auto', { tool_choice: { type: 'auto' } }],
    ['gemini', 'none', { toolConfig: { functionCallingConfig: { mode: 'NONE' } } }],
    ['gemini', 'auto', { toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }],
    ['openai', 'none', { tool_choice: 'none' }],
    ['openai', 'auto', { tool_choice: 'auto' }],
    ['mistral', 'none', { tool_choice: 'none' }],
    ['mistral', 'auto', { tool_choice: 'auto' }],
  ] as const)('%s, %s: adds only %j to the body', async (provider, toolChoice, field) => {
    const req = multiTurn(provider, 'model-x');
    expect(await requestBody({ ...req, toolChoice })).toStrictEqual({
      ...(await requestBody(req)),
      ...field,
    });
  });

  it.each(['claude', 'gemini', 'openai', 'mistral'] as const)(
    '%s: no tools bound, so no tool choice is sent',
    async (provider) => {
      const req = { ...multiTurn(provider, 'model-x'), tools: [] };
      expect(await requestBody({ ...req, toolChoice: 'none' })).toStrictEqual(await requestBody(req));
    },
  );
});

function withoutHistory(b: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...b };
  delete rest.messages;
  delete rest.contents;
  return rest;
}

describe('callAgentModel — a max-steps close-out after a reasoning turn changes nothing the provider checks before it', () => {
  it.each([
    [
      'claude',
      claudeBlocks([thinking('SIG_ROUND0', 'Paris first.'), toolUse('toolu_p', 'Paris')]),
      { tool_choice: { type: 'none' } },
    ],
    [
      'gemini',
      geminiParts([fnCall('Paris', 'fc_p', { thoughtSignature: 'SIG_ROUND0' })]),
      { toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
    ],
  ] as const)(
    "%s: round 0's tools and system, the turn echoed as returned, and no call allowed",
    async (provider, response, forbid) => {
      const req = multiTurn(provider, ECHO_MODEL[provider]);
      const roundZero = await requestBody({ ...req, messages: await recordTurns(provider, []) });
      const closeOut = await requestBody({
        ...req,
        messages: await recordTurns(provider, [response]),
        toolChoice: 'none',
      });
      expect(withoutHistory(closeOut)).toStrictEqual({ ...withoutHistory(roundZero), ...forbid });
      if (provider === 'claude') expectClaudeEcho(closeOut, [response]);
      else expectGeminiEcho(closeOut, [response]);
    },
  );
});

// ─── zero-tool requests (a tools-less "just reason" agent) ───

describe('callAgentModel — a zero-tool request omits `tools` entirely', () => {
  /** A valid tools-less agent: one user turn, no bound tools. */
  function zeroTool(provider: AgentModelRequest['provider'], model: string): AgentModelRequest {
    return {
      provider,
      model,
      system: 'You are helpful.',
      messages: [{ role: 'user', content: 'Just say hi.' }],
      tools: [],
      maxTokens: 1024,
    };
  }

  it('claude: no `tools` key (empty array not sent)', async () => {
    const { invoke, transport } = run({ content: [{ type: 'text', text: 'hi' }] });
    await invoke(zeroTool('claude', 'claude-opus-4-8'));
    expect(body(transport.requests[0]!)).not.toHaveProperty('tools');
  });

  it('openai: no `tools` key (empty array 400s)', async () => {
    const { invoke, transport } = run({ choices: [{ message: { content: 'hi' } }] });
    await invoke(zeroTool('openai', 'gpt-6-luna'));
    expect(body(transport.requests[0]!)).not.toHaveProperty('tools');
  });

  it('mistral: no `tools` key (empty array 400s)', async () => {
    const { invoke, transport } = run({ choices: [{ message: { content: 'hi' } }] });
    await invoke(zeroTool('mistral', 'mistral-large-latest'));
    expect(body(transport.requests[0]!)).not.toHaveProperty('tools');
  });

  it('gemini: no `tools` key (empty functionDeclarations 400s)', async () => {
    const { invoke, transport } = run({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] });
    await invoke(zeroTool('gemini', 'gemini-3.6-flash'));
    expect(body(transport.requests[0]!)).not.toHaveProperty('tools');
  });
});

// ─── dispatcher ───

describe('callAgentModel — dispatcher', () => {
  it('rejects an unknown provider with invalid_input', async () => {
    const req = { ...multiTurn('openai', 'gpt-6-luna'), provider: 'grok' as AgentModelRequest['provider'] };
    await expect(
      callAgentModel(
        req,
        stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data: {} }))),
        new HttpClient(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('throws provider_error when the response has no model turn', async () => {
    const { invoke } = run({ choices: [] });
    await expect(invoke(multiTurn('openai', 'gpt-6-luna'))).rejects.toMatchObject({ code: 'provider_error' });
  });
});
