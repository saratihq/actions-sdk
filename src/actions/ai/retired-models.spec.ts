import { HttpClient } from '../../core/http/client';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { type AgentConversationMessage, callAgentModel } from './agent-model';
import { claudeGenerateText } from './claude';
import { geminiGenerateText } from './gemini';
import { mistralGenerateText } from './mistral';
import { openaiGenerateText } from './openai';
import { refuseRetiredModel } from './retired-models';

afterEach(() => jest.restoreAllMocks());

describe('a model its vendor has turned off', () => {
  const actions = [claudeGenerateText, geminiGenerateText, mistralGenerateText, openaiGenerateText];

  it.each([
    ['gemini', geminiGenerateText, 'gemini-1.5-flash'],
    ['gemini', geminiGenerateText, 'gemini-1.5-pro'],
    ['gemini', geminiGenerateText, 'gemini-2.0-flash'],
    ['mistral', mistralGenerateText, 'open-mistral-nemo'],
  ] as const)(
    'fails a saved %s step or agent naming it before any request, saying to pick another',
    async (provider, action, model) => {
      const transport = new FakeTransport(() => ({ status: 200, headers: {}, data: {} }));
      const auth = stubAuth(transport, 'apiKey');
      const http = new HttpClient();
      const refusal = {
        code: 'invalid_input',
        retryable: false,
        message: `${provider}: ${model} has been retired and no longer answers; pick another model in this step`,
      };
      await expect(action.execute({ auth, http, props: { prompt: 'x', model } })).rejects.toMatchObject(
        refusal,
      );
      await expect(
        callAgentModel(
          { provider, model, system: '', messages: [{ role: 'user', content: 'x' }], tools: [] },
          auth,
          http,
        ),
      ).rejects.toMatchObject(refusal);
      expect(transport.requests).toHaveLength(0);
    },
  );

  it('is offered by no action, and one the vendor reroutes is not refused', () => {
    for (const { type, props } of actions) {
      for (const { value } of props.model.options as { value: string }[]) {
        expect(() => refuseRetiredModel(type.replace('.generate_text', ''), value)).not.toThrow();
      }
    }
    expect(() => refuseRetiredModel('gemini', 'gemini-2.5-pro')).not.toThrow();
  });

  it('is named in the catalog, so a picker can say so beside a saved one', () => {
    const named = actions.map((action) => [action.type, action.toManifest().props.model?.retired]);
    expect(Object.fromEntries(named)).toEqual({
      'claude.generate_text': undefined,
      'gemini.generate_text': ['gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-2.0-flash'],
      'mistral.generate_text': ['open-mistral-nemo'],
      'openai.generate_text': undefined,
    });
  });
});

const OFFERED = ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini'];
const DATED = [
  'gpt-4o-2024-08-06',
  'gpt-4o-2024-11-20',
  'gpt-4o-mini-2024-07-18',
  'gpt-4.1-2025-04-14',
  'gpt-4.1-mini-2025-04-14',
];

describe.each([...OFFERED, ...DATED])('a saved %s', (model) => {
  /** What a saved step and a saved agent send at `now`, and the model each says it ran on. */
  async function sentAt(now: string) {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(now));
    const transport = new FakeTransport(() => ({
      status: 200,
      headers: {},
      data: { choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] },
    }));
    const auth = stubAuth(transport, 'apiKey');
    const http = new HttpClient();
    const props = { prompt: 'x', model, temperature: 0.2, maxTokens: 100 };
    const out = await openaiGenerateText.execute({ auth, http, props });
    const turn = await callAgentModel(
      {
        provider: 'openai',
        model,
        system: '',
        messages: [{ role: 'user', content: 'x' }],
        tools: [{ name: 'pay', description: 'Pay.', parameters: { type: 'object' } }],
        temperature: 0.2,
        maxTokens: 100,
      },
      auth,
      http,
    );
    return { ranOn: [out.model, turn.model], bodies: transport.requests.map(({ body }) => body) };
  }

  it('runs as saved until OpenAI turns it off', async () => {
    const { ranOn, bodies } = await sentAt('2027-01-13T23:59:59.999Z');
    expect(ranOn).toEqual([model, model]);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject({ model, temperature: 0.2, max_completion_tokens: 100 });
      expect(body).not.toHaveProperty('reasoning_effort');
    }
  });

  it('runs on gpt-6-luna from that day, without reasoning, and says so', async () => {
    const { ranOn, bodies } = await sentAt('2027-01-14T00:00:00Z');
    expect(ranOn).toEqual(['gpt-6-luna', 'gpt-6-luna']);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject({
        model: 'gpt-6-luna',
        temperature: 0.2,
        max_completion_tokens: 100,
        reasoning_effort: 'none',
      });
    }
  });
});

it('an offered model that OpenAI turns off is shown with the one that takes over', () => {
  const shown = (openaiGenerateText.props.model.options as { label: string; value: string }[]).slice(2);
  expect(shown).toEqual(
    OFFERED.map((model) => ({ label: `${model} (gpt-6-luna from January 14, 2027)`, value: model })),
  );
});

it('an OpenAI step starts on gpt-6-luna, and offers gpt-6-sol too', () => {
  const { defaultValue, options } = openaiGenerateText.props.model;
  expect(defaultValue).toBe('gpt-6-luna');
  expect((options as unknown[]).slice(0, 2)).toEqual([
    { label: 'gpt-6-luna', value: 'gpt-6-luna' },
    { label: 'gpt-6-sol', value: 'gpt-6-sol' },
  ]);
});

it('gpt-6-sol runs without reasoning, and nothing takes over from it', async () => {
  const answer = { choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] };
  const transport = new FakeTransport(() => ({ status: 200, headers: {}, data: answer }));
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-06-01T00:00:00Z'));
  const props = { prompt: 'x', model: 'gpt-6-sol' };
  const out = await openaiGenerateText.execute({
    auth: stubAuth(transport, 'apiKey'),
    http: new HttpClient(),
    props,
  });
  expect(out.model).toBe('gpt-6-sol');
  expect(transport.requests[0]!.body).toMatchObject({ model: 'gpt-6-sol', reasoning_effort: 'none' });
});

it('an agent whose saved model is turned off between two turns goes on with the same conversation', async () => {
  const call = { id: 'c1', type: 'function', function: { name: 'pay', arguments: '{"amount":1}' } };
  const answers = [
    { choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] },
    { choices: [{ message: { content: 'Paid.' }, finish_reason: 'stop' }] },
  ];
  const transport = new FakeTransport(() => ({ status: 200, headers: {}, data: answers.shift() }));
  const now = jest.spyOn(Date, 'now');
  const messages: AgentConversationMessage[] = [{ role: 'user', content: 'Pay the invoice.' }];
  const turn = () =>
    callAgentModel(
      {
        provider: 'openai',
        model: 'gpt-4o',
        system: '',
        messages,
        tools: [{ name: 'pay', description: 'Pay.', parameters: { type: 'object' } }],
      },
      stubAuth(transport, 'apiKey'),
      new HttpClient(),
    );

  now.mockReturnValue(Date.parse('2027-01-13T23:59:00Z'));
  const { toolCalls } = await turn();
  messages.push(
    { role: 'assistant', content: '', toolCalls },
    { role: 'tool', toolCallId: 'c1', content: 'done' },
  );
  now.mockReturnValue(Date.parse('2027-01-14T00:01:00Z'));
  expect(await turn()).toMatchObject({ text: 'Paid.', toolCalls: [], model: 'gpt-6-luna' });

  expect(transport.requests.map(({ body }) => body)).toMatchObject([
    { model: 'gpt-4o' },
    {
      model: 'gpt-6-luna',
      reasoning_effort: 'none',
      messages: [
        { role: 'user', content: 'Pay the invoice.' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: 'c1', content: 'done' },
      ],
    },
  ]);
});

it("a Mistral agent's request keeps Mistral's own token limit and no reasoning setting", async () => {
  const answer = { choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] };
  const transport = new FakeTransport(() => ({ status: 200, headers: {}, data: answer }));
  const messages = [{ role: 'user' as const, content: 'x' }];
  const model = 'mistral-small-latest';
  await callAgentModel(
    { provider: 'mistral', model, system: '', messages, tools: [], maxTokens: 100 },
    stubAuth(transport, 'apiKey'),
    new HttpClient(),
  );
  expect(transport.requests[0]!.body).toEqual({ model, messages, max_tokens: 100 });
});
