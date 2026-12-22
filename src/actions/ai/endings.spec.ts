import { HttpClient } from '../../core/http/client';
import type { JsonValue, NormalizedRequest, NormalizedResponse } from '../../core/http/types';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { type AgentConversationMessage, type AgentProvider, callAgentModel } from './agent-model';
import { claudeGenerateText } from './claude';
import { geminiGenerateText } from './gemini';
import { mistralGenerateText } from './mistral';
import { openaiGenerateText } from './openai';

type Handler = (req: NormalizedRequest, i: number) => NormalizedResponse;

const PROVIDERS = {
  claude: { action: claudeGenerateText, model: 'claude-sonnet-5' },
  gemini: { action: geminiGenerateText, model: 'gemini-3.6-flash' },
  mistral: { action: mistralGenerateText, model: 'mistral-large-latest' },
  openai: { action: openaiGenerateText, model: 'gpt-6-luna' },
} as const;

interface Said {
  text?: string;
  call?: boolean;
  /** Fields beside the vendor's own stop reason. */
  extra?: Record<string, unknown>;
}

function response(provider: AgentProvider, reason: string | undefined, said: Said): unknown {
  const { text, call, extra } = said;
  if (provider === 'claude') {
    const content = [
      ...(text === undefined ? [] : [{ type: 'text', text }]),
      ...(call ? [{ type: 'tool_use', id: 'c1', name: 'pay', input: { amount: 1 } }] : []),
    ];
    return { content, stop_reason: reason, ...extra };
  }
  if (provider === 'gemini') {
    const parts = [
      ...(text === undefined ? [] : [{ text }]),
      ...(call ? [{ functionCall: { id: 'c1', name: 'pay', args: { amount: 1 } } }] : []),
    ];
    return { candidates: [{ content: { role: 'model', parts }, finishReason: reason, ...extra }] };
  }
  const calls = [{ id: 'c1', type: 'function', function: { name: 'pay', arguments: '{"amount":1}' } }];
  const message = { role: 'assistant', content: text ?? null, ...(call ? { tool_calls: calls } : {}) };
  return { choices: [{ message: { ...message, ...extra }, finish_reason: reason }] };
}

const ok = (data: unknown): NormalizedResponse => ({ status: 200, headers: {}, data });

function fake(handler: Handler) {
  const transport = new FakeTransport(handler);
  return { auth: stubAuth(transport, 'apiKey'), http: new HttpClient(), transport };
}

const step = (provider: AgentProvider, handler: Handler, props: Record<string, unknown> = {}) =>
  PROVIDERS[provider].action.execute({
    ...fake(handler),
    props: { prompt: 'Summarize the report.', model: PROVIDERS[provider].model, ...props },
  });

function agent(provider: AgentProvider, handler: Handler, messages?: AgentConversationMessage[]) {
  const { auth, http } = fake(handler);
  return callAgentModel(
    {
      provider,
      model: PROVIDERS[provider].model,
      system: '',
      messages: messages ?? [{ role: 'user', content: 'Pay the invoice.' }],
      tools: [{ name: 'pay', description: 'Pay an amount.', parameters: { type: 'object' } }],
    },
    auth,
    http,
  );
}

const failure = (message: string) => ({ code: 'provider_error', retryable: false, message });

const FINISHED = [
  ['claude', 'end_turn'],
  ['claude', 'stop_sequence'],
  ['claude', 'tool_use'],
  ['gemini', 'STOP'],
  ['mistral', 'stop'],
  ['mistral', 'tool_calls'],
  ['openai', 'stop'],
  ['openai', 'tool_calls'],
  ['openai', 'function_call'],
  ['claude', undefined],
  ['gemini', undefined],
  ['mistral', undefined],
  ['openai', undefined],
] as const;

const OUT_OF_CONTEXT =
  "the conversation filled the model's context window before the answer was complete; send less, or pick a model with a larger one";
const CUT_OFF = [
  ['claude', 'max_tokens', "the answer was cut off at the model's token limit; ask for less in one answer"],
  ['gemini', 'MAX_TOKENS', "the answer was cut off at the model's token limit; ask for less in one answer"],
  ['mistral', 'length', "the answer was cut off at the model's token limit; ask for less in one answer"],
  ['openai', 'length', "the answer was cut off at the model's token limit; ask for less in one answer"],
  ['claude', 'model_context_window_exceeded', OUT_OF_CONTEXT],
  ['mistral', 'model_length', OUT_OF_CONTEXT],
  [
    'gemini',
    'CONTINUATION',
    'the answer is longer than one call to this model can return; ask for less in one answer',
  ],
] as const;

const STOPPED = [
  ['claude', 'pause_turn'],
  ['claude', 'a_reason_added_later'],
  ['gemini', 'RECITATION'],
  ['gemini', 'MALFORMED_FUNCTION_CALL'],
  ['gemini', 'OTHER'],
  ['mistral', 'error'],
] as const;

const REFUSED = [
  ['claude', 'refusal', {}, ''],
  ['claude', 'refusal', { stop_details: { type: 'refusal', category: 'cyber' } }, ' (cyber)'],
  ['gemini', 'SAFETY', {}, ' (SAFETY)'],
  ['gemini', 'PROHIBITED_CONTENT', {}, ' (PROHIBITED_CONTENT)'],
  ['openai', 'content_filter', {}, ' (content_filter)'],
  ['openai', 'stop', { refusal: 'I cannot help with "Pay the invoice."' }, ''],
] as const;

describe('an agent turn is used only when it ended as a whole answer', () => {
  it.each(FINISHED)('%s, %s: the calls and the text are returned', async (provider, reason) => {
    const turn = await agent(provider, () => ok(response(provider, reason, { text: 'Paying.', call: true })));
    expect(turn).toEqual({
      model: PROVIDERS[provider].model,
      text: 'Paying.',
      toolCalls: [{ id: 'c1', name: 'pay', input: { amount: 1 } }],
    });
  });

  it.each(CUT_OFF)(
    '%s, %s: fails, so no call of the cut-off turn is run',
    async (provider, reason, message) => {
      for (const said of [{ text: 'Paying' }, { call: true }, { text: 'Paying', call: true }]) {
        await expect(agent(provider, () => ok(response(provider, reason, said)))).rejects.toMatchObject(
          failure(`${provider}: ${message}`),
        );
      }
    },
  );

  it.each(CUT_OFF.filter(([, , message]) => message.startsWith('the answer was cut off')))(
    '%s, %s with nothing written: says that thinking used the limit',
    async (provider, reason) => {
      await expect(agent(provider, () => ok(response(provider, reason, {})))).rejects.toMatchObject(
        failure(
          `${provider}: thinking used the model's whole token limit before any text was written; ask for less in one answer`,
        ),
      );
    },
  );

  it.each(STOPPED)('%s, %s: fails naming the reason', async (provider, reason) => {
    await expect(
      agent(provider, () => ok(response(provider, reason, { text: 'Paying', call: true }))),
    ).rejects.toMatchObject(
      failure(`${provider}: the model stopped before its answer was complete (${reason})`),
    );
  });

  it.each(REFUSED)('%s, %s %j: fails as a refusal', async (provider, reason, extra, code) => {
    await expect(
      agent(provider, () => ok(response(provider, reason, { text: 'I', extra }))),
    ).rejects.toMatchObject(failure(`${provider}: the model refused to answer${code}`));
  });

  it.each(['claude', 'gemini', 'mistral', 'openai'] as const)(
    '%s: a finished turn with no text and no call fails',
    async (provider) => {
      for (const text of [undefined, '', ' \n']) {
        await expect(
          agent(provider, () => ok(response(provider, undefined, { text }))),
        ).rejects.toMatchObject(
          failure(`${provider}: the model ended its turn with no text and no tool call`),
        );
      }
    },
  );

  describe('after a tool result', () => {
    const paid: AgentConversationMessage[] = [
      { role: 'user', content: 'Pay the invoice.' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'pay', input: {} }] },
      { role: 'tool', toolCallId: 'c1', content: 'paid' },
    ];
    const empty = (provider: AgentProvider, reason: string | undefined) =>
      agent(provider, () => ok(response(provider, reason, {})), paid);

    it.each([
      ['claude', 'end_turn'],
      ['gemini', 'STOP'],
      ['mistral', 'stop'],
      ['openai', 'stop'],
    ] as const)('%s, %s: may end its turn with nothing to add', async (provider, reason) => {
      expect(await empty(provider, reason)).toEqual({ model: PROVIDERS[provider].model, toolCalls: [] });
      const asked: AgentConversationMessage[] = [...paid, { role: 'user', content: 'And the next one?' }];
      await expect(agent(provider, () => ok(response(provider, reason, {})), asked)).rejects.toMatchObject(
        failure(`${provider}: the model ended its turn with no text and no tool call`),
      );
    });

    it('gemini: a turn that only thought has nothing to add either', async () => {
      const parts = [{ text: 'Nothing to say.', thought: true, thoughtSignature: 'sig' }];
      const said = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] };
      expect(await agent('gemini', () => ok(said), paid)).toEqual({
        model: PROVIDERS.gemini.model,
        toolCalls: [],
        replay: { provider: 'gemini', content: parts },
      });
    });

    it.each([
      ['claude', undefined, 'the model ended its turn with no text and no tool call'],
      ['claude', 'refusal', 'the model refused to answer'],
      ['claude', 'pause_turn', 'the model stopped before its answer was complete (pause_turn)'],
      ['claude', 'tool_use', 'the model ended its turn with no text and no tool call'],
      ['gemini', undefined, 'the model ended its turn with no text and no tool call'],
      [
        'gemini',
        'MALFORMED_FUNCTION_CALL',
        'the model stopped before its answer was complete (MALFORMED_FUNCTION_CALL)',
      ],
      ['mistral', undefined, 'the model ended its turn with no text and no tool call'],
      ['mistral', 'tool_calls', 'the model ended its turn with no text and no tool call'],
      ['openai', undefined, 'the model ended its turn with no text and no tool call'],
      ['openai', 'tool_calls', 'the model ended its turn with no text and no tool call'],
      ['openai', 'content_filter', 'the model refused to answer (content_filter)'],
    ] as const)('%s, %s: an empty turn still fails', async (provider, reason, message) => {
      await expect(empty(provider, reason)).rejects.toMatchObject(failure(`${provider}: ${message}`));
    });
  });

  it('gemini: a thought is not an answer', async () => {
    const parts = [{ text: 'Weighing it up', thought: true }];
    await expect(
      agent('gemini', () => ok({ candidates: [{ content: { parts }, finishReason: 'STOP' }] })),
    ).rejects.toMatchObject(failure('gemini: the model ended its turn with no text and no tool call'));
  });

  it('gemini: a blocked prompt fails as a refusal, in an agent and in a step', async () => {
    const blocked = (): NormalizedResponse => ok({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } });
    const refused = failure('gemini: the model refused to answer (PROHIBITED_CONTENT)');
    await expect(agent('gemini', blocked)).rejects.toMatchObject(refused);
    await expect(step('gemini', blocked)).rejects.toMatchObject(refused);
  });
});

describe('a text step says when its text is not the whole answer', () => {
  it.each(FINISHED)('%s, %s: returns the text alone', async (provider, reason) => {
    expect(await step(provider, () => ok(response(provider, reason, { text: 'Done.' })))).toEqual({
      text: 'Done.',
      model: PROVIDERS[provider].model,
    });
  });

  it.each([
    ['claude', 'model_context_window_exceeded', OUT_OF_CONTEXT],
    ['mistral', 'length', 'the answer was cut off at Max tokens; raise it, or ask for less in one answer'],
    ['mistral', 'model_length', OUT_OF_CONTEXT],
    ...STOPPED.map(
      ([provider, reason]) =>
        [provider, reason, `the model stopped before its answer was complete (${reason})`] as const,
    ),
  ] as const)('%s, %s: returns the text with why it ends early', async (provider, reason, incomplete) => {
    expect(await step(provider, () => ok(response(provider, reason, { text: 'The report' })))).toEqual({
      text: 'The report',
      model: PROVIDERS[provider].model,
      incomplete,
    });
    await expect(step(provider, () => ok(response(provider, reason, {})))).rejects.toMatchObject({
      code: 'provider_error',
      retryable: false,
    });
  });

  it.each(REFUSED)('%s, %s %j: fails as a refusal, text or not', async (provider, reason, extra, code) => {
    for (const text of [undefined, 'I']) {
      await expect(
        step(provider, () => ok(response(provider, reason, { text, extra }))),
      ).rejects.toMatchObject(failure(`${provider}: the model refused to answer${code}`));
    }
  });
});

describe('a Mistral model that reasons answers in chunks', () => {
  const chunks = [
    { type: 'thinking', thinking: [{ type: 'text', text: 'Weighing it up' }] },
    { type: 'text', text: 'Go to ' },
    { type: 'text', text: 'Paris.' },
  ];
  const answer = (content: unknown, extra: Record<string, unknown> = {}, finish_reason = 'stop') =>
    ok({ choices: [{ message: { role: 'assistant', content, ...extra }, finish_reason }] });

  it('the step joins its text chunks and leaves the thinking out', async () => {
    expect(await step('mistral', () => answer(chunks))).toEqual({
      text: 'Go to Paris.',
      model: 'mistral-large-latest',
    });
  });

  it('only text chunks count as the answer', async () => {
    const other = { type: 'reference', text: 'source 1', reference_ids: [1] };
    expect(await step('mistral', () => answer([...chunks, other]))).toMatchObject({ text: 'Go to Paris.' });
  });

  it('the step says so when thinking used Max tokens', async () => {
    await expect(step('mistral', () => answer([chunks[0]], {}, 'length'))).rejects.toMatchObject(
      failure(
        'mistral: thinking used the whole Max tokens budget before any text was written; thinking counts toward Max tokens, so raise it',
      ),
    );
  });

  it.each([
    ['mistral-large-latest', 16_384],
    ['mistral-small-latest', 1024],
    ['mistral-unlisted', 16_384],
  ])('%s takes %i when Max tokens is blank', async (model, max_tokens) => {
    const { transport, ...io } = fake(() => answer('ok'));
    await mistralGenerateText.execute({ ...io, props: { prompt: 'x', model } });
    expect(transport.requests[0]!.body).toMatchObject({ model, max_tokens });
  });

  it('the agent sends the chunks back unchanged, and only to Mistral', async () => {
    const tool_calls = [{ id: 'c1', type: 'function', function: { name: 'pay', arguments: '{}' } }];
    const turn = await agent('mistral', () => answer(chunks, { tool_calls }, 'tool_calls'));
    expect(turn).toEqual({
      model: PROVIDERS.mistral.model,
      text: 'Go to Paris.',
      toolCalls: [{ id: 'c1', name: 'pay', input: {} }],
      replay: { provider: 'mistral', content: chunks },
    });
    const messages: AgentConversationMessage[] = [
      { role: 'user', content: 'Pay.' },
      { role: 'assistant', content: 'Go to Paris.', toolCalls: turn.toolCalls, replay: turn.replay! },
      { role: 'tool', toolCallId: 'c1', content: 'paid' },
    ];
    for (const [provider, content] of [
      ['mistral', chunks],
      ['openai', 'Go to Paris.'],
    ] as const) {
      let sent: unknown;
      await agent(
        provider,
        (req) => {
          sent = (req.body as { messages: JsonValue[] }).messages[1];
          return answer('Done.');
        },
        messages,
      );
      expect(sent).toEqual({ role: 'assistant', content, tool_calls });
    }
  });

  it('a plain answer carries no replay', async () => {
    expect(await agent('mistral', () => answer('Done.'))).toMatchObject({ text: 'Done.', toolCalls: [] });
  });
});

describe('a failed model call names the status and the code, never the vendor’s words', () => {
  const PROMPT = 'Summarize the report.';

  it.each([
    [
      'claude',
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: PROMPT } },
      'claude: HTTP 400 (invalid_request_error)',
    ],
    [
      'claude',
      529,
      { type: 'error', error: { type: 'overloaded_error', message: PROMPT } },
      'claude: HTTP 529 (overloaded_error)',
    ],
    [
      'gemini',
      400,
      {
        error: {
          code: 400,
          message: PROMPT,
          status: 'INVALID_ARGUMENT',
          details: [{ reason: 'API_KEY_INVALID' }, { fieldViolations: [{ description: PROMPT }] }],
        },
      },
      'gemini: HTTP 400 (INVALID_ARGUMENT, API_KEY_INVALID)',
    ],
    [
      'openai',
      429,
      { error: { message: PROMPT, type: 'insufficient_quota', code: 'insufficient_quota', param: null } },
      'openai: HTTP 429 (insufficient_quota)',
    ],
    [
      'mistral',
      422,
      { detail: [{ type: 'string_type', loc: ['body'], msg: PROMPT, input: PROMPT }] },
      'mistral: HTTP 422',
    ],
    [
      'mistral',
      400,
      { object: 'error', message: PROMPT, type: 'invalid_request_error', code: '3051' },
      'mistral: HTTP 400 (invalid_request_error, 3051)',
    ],
    ['openai', 400, { error: { message: PROMPT, code: '1500' } }, 'openai: HTTP 400 (1500)'],
    ['openai', 400, { error: { message: PROMPT, type: PROMPT, code: PROMPT } }, 'openai: HTTP 400'],
    ['claude', 502, `<html>${PROMPT}</html>`, 'claude: HTTP 502'],
  ] as const)('%s %i', async (provider, status, data, message) => {
    for (const call of [step, agent]) {
      const thrown: unknown = await call(provider, () => ({ status, headers: {}, data })).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(thrown).toMatchObject({
        code: 'http_error',
        status,
        message,
        retryable: status === 429 || status >= 500,
      });
      expect(JSON.stringify([thrown, (thrown as Error).message, (thrown as Error).cause])).not.toContain(
        PROMPT,
      );
    }
  });

  it.each([
    ['claude', 404, { type: 'error', error: { type: 'not_found_error', message: 'model: x' } }],
    ['gemini', 404, { error: { code: 404, status: 'NOT_FOUND', message: 'models/x is not found' } }],
    ['openai', 404, { error: { type: 'invalid_request_error', code: 'model_not_found', message: 'x' } }],
    ['mistral', 400, { object: 'error', type: 'invalid_model', code: '1500', message: 'Invalid model: x' }],
  ] as const)('%s %i for an unknown model says to pick another', async (provider, status, data) => {
    for (const call of [step, agent]) {
      await expect(call(provider, () => ({ status, headers: {}, data }))).rejects.toMatchObject({
        code: 'invalid_input',
        status,
        retryable: false,
        message: `${provider}: ${PROVIDERS[provider].model} was not found, so it has been retired or this key cannot use it; pick another model in this step`,
      });
    }
  });
});

describe('a long Gemini answer keeps the parts that arrived', () => {
  const part = (text: string, finishReason: string, token?: string): NormalizedResponse =>
    ok({
      candidates: [
        {
          content: { role: 'model', parts: [{ text }] },
          finishReason,
          ...(token ? { continuationToken: token } : {}),
        },
      ],
      usageMetadata: { totalTokenCount: 10 },
    });
  const busy: NormalizedResponse = {
    status: 503,
    headers: {},
    data: { error: { code: 503, status: 'UNAVAILABLE', message: 'try later' } },
  };
  const long = (handler: Handler, maxTokens = 262_144) => {
    const io = fake(handler);
    const props = { prompt: 'Write the report.', model: 'gemini-4-carbon', maxTokens };
    const run = geminiGenerateText.execute({ auth: io.auth, http: io.http, props });
    run.catch(() => undefined);
    return { run, requests: io.transport.requests };
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('sends a hop again after a passing failure, with the same token', async () => {
    const answers = [part('One, ', 'CONTINUATION', 't1'), busy, busy, part('two.', 'STOP')];
    const { run, requests } = long((_, i) => answers[i]!);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(await run).toEqual({
      text: 'One, two.',
      model: 'gemini-4-carbon',
      usage: { totalTokenCount: 20 },
    });
    const tokens = requests.map((req) => (req.body as Record<string, unknown>).continuationToken);
    expect(tokens).toEqual([undefined, 't1', 't1', 't1']);
  });

  it('gives back the text so far when the hop goes on failing', async () => {
    const { run, requests } = long((_, i) => (i === 0 ? part('One, ', 'CONTINUATION', 't1') : busy));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(await run).toEqual({
      text: 'One, ',
      model: 'gemini-4-carbon',
      usage: { totalTokenCount: 10 },
      incomplete: 'only part of the answer arrived. gemini: HTTP 503 (UNAVAILABLE)',
    });
    expect(requests).toHaveLength(4);
  });

  it('does not send a refused hop or a timed-out one again', async () => {
    const refused = long((_, i) =>
      i === 0 ? part('One, ', 'CONTINUATION', 't1') : { status: 400, headers: {}, data: {} },
    );
    await jest.advanceTimersByTimeAsync(60_000);
    expect((await refused.run).incomplete).toBe('only part of the answer arrived. gemini: HTTP 400');
    expect(refused.requests).toHaveLength(2);

    const hung = long((_, i) =>
      i === 0 ? part('One, ', 'CONTINUATION', 't1') : (new Promise(() => undefined) as never),
    );
    await jest.advanceTimersByTimeAsync(1_300_000);
    expect(await hung.run).toMatchObject({
      text: 'One, ',
      incomplete: 'only part of the answer arrived. request timed out after 1200000ms',
    });
    expect(hung.requests).toHaveLength(2);
  });

  it('fails with the hop’s own error when no text had arrived', async () => {
    const { run } = long((_, i) => (i === 0 ? part('', 'CONTINUATION', 't1') : busy));
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(run).rejects.toMatchObject({ code: 'http_error', status: 503 });
  });

  it('sends a failed first request only once', async () => {
    const { run, requests } = long(() => busy);
    await expect(run).rejects.toMatchObject({ code: 'http_error', status: 503 });
    expect(requests).toHaveLength(1);
  });

  it('stops after the requests that Max tokens allows, though the vendor says to go on', async () => {
    const { run, requests } = long((_, i) => part(`${i} `, 'CONTINUATION', `t${i}`), 100_000);
    expect(await run).toMatchObject({
      text: '0 1 2 3 4 ',
      incomplete: 'only part of the answer arrived. gemini: the answer did not end within 5 requests',
    });
    expect(requests).toHaveLength(5);
  });

  it('starts no request after an hour', async () => {
    const { run, requests } = long((_, i) => {
      jest.setSystemTime(Date.now() + 1_000_000);
      return part(`${i} `, 'CONTINUATION', `t${i}`);
    });
    expect(await run).toMatchObject({
      text: '0 1 2 3 ',
      incomplete: 'only part of the answer arrived. gemini: the answer took over an hour',
    });
    expect(requests).toHaveLength(4);
  });
});
