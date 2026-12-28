import { HttpClient } from '../../core/http/client';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { callAgentModel } from './agent-model';
import { claudeGenerateText } from './claude';
import { geminiGenerateText } from './gemini';
import { mistralGenerateText } from './mistral';
import { openaiGenerateText } from './openai';
import { refuseRetiredModel } from './retired-models';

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
