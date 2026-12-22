import { HttpClient } from '../../core/http/client';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { callAgentModel } from './agent-model';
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
        expect(() => refuseRetiredModel(type, value)).not.toThrow();
      }
    }
    expect(() => refuseRetiredModel('gemini', 'gemini-2.5-pro')).not.toThrow();
  });
});

describe.each(['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini'])('a saved %s', (model) => {
  /** What a saved step and a saved agent send at `now`, and what the step says it ran on. */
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
    await callAgentModel(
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
    return { ranOn: out.model, bodies: transport.requests.map(({ body }) => body) };
  }

  it('runs as saved until OpenAI turns it off', async () => {
    const { ranOn, bodies } = await sentAt('2027-01-13T23:59:59.999Z');
    expect(ranOn).toBe(model);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject({ model, temperature: 0.2, max_completion_tokens: 100 });
      expect(body).not.toHaveProperty('reasoning_effort');
    }
  });

  it('runs on gpt-6-luna from that day, without reasoning, and says so', async () => {
    const { ranOn, bodies } = await sentAt('2027-01-14T00:00:00Z');
    expect(ranOn).toBe('gpt-6-luna');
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

  it('is shown with the model that takes over', () => {
    expect(openaiGenerateText.props.model.options).toContainEqual({
      label: `${model} (gpt-6-luna from January 14, 2027)`,
      value: model,
    });
  });
});

it('an OpenAI step starts on gpt-6-luna', () => {
  expect(openaiGenerateText.props.model).toMatchObject({ defaultValue: 'gpt-6-luna' });
  expect(openaiGenerateText.props.model.options).toContainEqual({ label: 'gpt-6-luna', value: 'gpt-6-luna' });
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
