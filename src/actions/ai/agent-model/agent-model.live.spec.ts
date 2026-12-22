import { createDirectAuth } from '../../../core/auth-factories';
import { HttpClient } from '../../../core/http/client';
import type { JsonValue } from '../../../core/http/types';
import { liveDescribe, reportLive } from '../../../testing/live';
import { agentModelAuth, callAgentModel } from './index';
import type {
  AgentConversationMessage,
  AgentModelRequest,
  AgentModelResult,
  AgentProvider,
  AgentToolSchema,
} from './types';

// LIVE behind ORCHESTR_LIVE=1; a vendor with no key is skipped, and the last line names it.

interface Suite {
  provider: AgentProvider;
  model: string;
  key: string;
  /** Whether the model thinks, so its tool turn must come back with something to send back. */
  thinks: boolean;
  /** Sent where the vendor takes one beside tools. */
  temperature?: number;
  /** A change to round 2 that the vendor's documentation says it answers with a 400. */
  refuses?: { what: string; change: (req: AgentModelRequest) => AgentModelRequest };
}

const MAX_TOKENS = 8_192;
const ROUND_ONE_ATTEMPTS = 3;
const ROUND_TWO_ATTEMPTS = 2;
const TIMEOUT = 600_000;

const WEATHER: AgentToolSchema = {
  name: 'get_weather',
  description: 'Get the current weather for one city.',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
};

const PROMPT =
  'I am choosing between Paris and Tokyo for an outdoor lunch today. Call get_weather for both cities in the ' +
  'same turn, two calls at once. If a call fails, call it again. Then weigh the two forecasts and recommend one city.';

const BUSY = JSON.stringify({ error: { message: 'The weather service is busy. Call get_weather again.' } });

function withoutSignatures(req: AgentModelRequest): AgentModelRequest {
  const unsigned = (part: Record<string, JsonValue>): Record<string, JsonValue> => {
    const rest = { ...part };
    delete rest.thoughtSignature;
    return rest;
  };
  return {
    ...req,
    messages: req.messages.map((message) =>
      message.replay
        ? {
            ...message,
            replay: {
              ...message.replay,
              content: (message.replay.content as Record<string, JsonValue>[]).map(unsigned),
            },
          }
        : message,
    ),
  };
}

const SUITES: Suite[] = [
  {
    provider: 'gemini',
    model: 'gemini-3.6-flash',
    key: 'GEMINI_API_KEY',
    thinks: true,
    refuses: { what: 'a call sent back without its signature', change: withoutSignatures },
  },
  { provider: 'claude', model: 'claude-sonnet-5', key: 'ANTHROPIC_API_KEY', thinks: true },
  {
    provider: 'claude',
    model: 'claude-sonnet-5-6',
    key: 'ANTHROPIC_API_KEY',
    thinks: true,
    refuses: { what: 'the tools taken away after it thought', change: (req) => ({ ...req, tools: [] }) },
  },
  { provider: 'mistral', model: 'mistral-large-latest', key: 'MISTRAL_API_KEY', thinks: true },
  { provider: 'openai', model: 'gpt-6-luna', key: 'OPENAI_API_KEY', thinks: false, temperature: 0.2 },
];

/** The conversation after `turn`, each call answered by `result`. */
function answered(
  messages: AgentConversationMessage[],
  turn: AgentModelResult,
  result: (index: number) => string,
): AgentConversationMessage[] {
  return [
    ...messages,
    {
      role: 'assistant',
      content: turn.text ?? '',
      toolCalls: turn.toolCalls,
      ...(turn.replay ? { replay: turn.replay } : {}),
    },
    ...turn.toolCalls.map((call, index) => ({
      role: 'tool' as const,
      toolCallId: call.id,
      content: result(index),
    })),
  ];
}

const forecast = (index: number): string => JSON.stringify({ tempC: 18 + index, sky: 'clear' });

function liveSuite({ provider, model, key, thinks, temperature, refuses }: Suite): void {
  const value = process.env[key];
  const label = `${provider} ${model}`;
  (value ? describe : describe.skip)(label, () => {
    const http = new HttpClient();
    const auth = createDirectAuth(agentModelAuth[provider], { type: 'apiKey', value: value ?? '' });
    let roundTwo: AgentConversationMessage[];

    const request = (messages: AgentConversationMessage[]): AgentModelRequest => ({
      provider,
      model,
      system: '',
      messages,
      tools: [WEATHER],
      maxTokens: MAX_TOKENS,
      ...(temperature === undefined ? {} : { temperature }),
    });

    async function send(what: string, req: AgentModelRequest): Promise<AgentModelResult> {
      const turn = await callAgentModel(req, auth, http).catch((err: Error) => {
        console.log(`live: ${label}, ${what} → ${err.message}`);
        throw err;
      });
      const text = turn.text ? 'text' : 'no text';
      console.log(
        `live: ${label}, ${what} → ${turn.toolCalls.length} calls, ${text}, ${turn.usage?.outputTokens} output tokens`,
      );
      return turn;
    }

    /** The first of `attempts` turns that `fits`; a model may answer another way, so this is not a failure of ours. */
    async function sendUntil(
      what: string,
      attempts: number,
      req: AgentModelRequest,
      fits: (turn: AgentModelResult) => boolean,
    ): Promise<AgentModelResult> {
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const turn = await send(`${what}, attempt ${attempt}`, req);
        if (fits(turn)) return turn;
      }
      throw new Error(`${label}: ${what} never went as asked in ${attempts} attempts`);
    }

    const check = (name: string, run: () => Promise<void>): void => {
      it(name, run, TIMEOUT * ROUND_ONE_ATTEMPTS);
    };

    check('round 1 makes two calls at once', async () => {
      const opening: AgentConversationMessage[] = [{ role: 'user', content: PROMPT }];
      const turn = await sendUntil(
        'round 1',
        ROUND_ONE_ATTEMPTS,
        request(opening),
        ({ toolCalls, replay }) => toolCalls.length >= 2 && (!thinks || replay !== undefined),
      );
      expect(new Set(turn.toolCalls.map((call) => call.id)).size).toBe(turn.toolCalls.length);
      roundTwo = answered(opening, turn, (index) => (index === 1 ? BUSY : forecast(index)));
    });

    check('round 2 takes one result and one error, and round 3 answers', async () => {
      const again = await sendUntil(
        'round 2, one result and one error',
        ROUND_TWO_ATTEMPTS,
        request(roundTwo),
        ({ toolCalls }) => toolCalls.length > 0,
      );
      const last = await send('round 3', request(answered(roundTwo, again, forecast)));
      expect(last.toolCalls).toEqual([]);
      expect(last.text).toMatch(/Paris|Tokyo/);
    });

    check('tool choice none keeps the tools and calls none', async () => {
      const turn = await send('round 2, tool choice none', { ...request(roundTwo), toolChoice: 'none' });
      expect(turn.toolCalls).toEqual([]);
    });

    if (refuses) {
      check(`refuses ${refuses.what} with a 400`, async () => {
        await expect(
          send(`round 2, ${refuses.what}`, refuses.change(request(roundTwo))),
        ).rejects.toMatchObject({ code: 'http_error', status: 400 });
      });
    }

    check('an answer cut off at the limit fails', async () => {
      const essay = request([{ role: 'user', content: 'Write 500 words about lunch in Paris.' }]);
      await expect(send('cut off', { ...essay, tools: [], maxTokens: 16 })).rejects.toMatchObject({
        code: 'provider_error',
        message: expect.stringContaining('ask for less in one answer') as string,
      });
    });

    check('a model it does not have says to pick another', async () => {
      const missing = { ...request([{ role: 'user', content: 'Hello.' }]), model: `${model}-not-a-model` };
      await expect(send('unknown model', missing)).rejects.toMatchObject({
        code: 'invalid_input',
        message: expect.stringContaining('pick another model') as string,
      });
    });
  });
}

liveDescribe('agent model — live', () => {
  SUITES.forEach(liveSuite);

  const openaiKey = process.env.OPENAI_API_KEY;
  (openaiKey ? it : it.skip)(
    'openai gpt-6-sol calls a tool, with a temperature',
    async () => {
      const turn = await callAgentModel(
        {
          provider: 'openai',
          model: 'gpt-6-sol',
          system: '',
          messages: [{ role: 'user', content: 'Call get_weather for Paris.' }],
          tools: [WEATHER],
          temperature: 0.2,
          maxTokens: 1_024,
        },
        createDirectAuth(agentModelAuth.openai, { type: 'apiKey', value: openaiKey ?? '' }),
        new HttpClient(),
      );
      console.log(`live: openai gpt-6-sol → ${turn.toolCalls.length} calls`);
      expect(turn.toolCalls[0]).toMatchObject({ name: 'get_weather' });
    },
    TIMEOUT,
  );

  it('says which vendors it tested', () => {
    reportLive(Object.fromEntries(SUITES.map(({ provider, model, key }) => [`${provider} ${model}`, key])));
  });
});
