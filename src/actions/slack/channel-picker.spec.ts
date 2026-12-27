import { HttpClient } from '../../core/http/client';
import { DirectTransport } from '../../core/http/transport-direct';
import type { FetchLike, FetchLikeResponse } from '../../core/http/types';
import { fakeResponse, stubAuth } from '../../testing/fakes';
import { slackOAuth } from './common';
import { sendChannelMessage } from './send-channel-message';

const json = (body: unknown): FetchLikeResponse =>
  fakeResponse(200, JSON.stringify(body), { 'content-type': 'application/json' });

const CHANNELS: Array<Record<string, unknown>> = [
  { id: 'C1', name: 'social', is_private: false, is_archived: false },
  { id: 'C2', name: 'growth-listening', is_private: true, is_archived: false },
];

function slackAuth(answer: Record<string, unknown> = { ok: true, channels: CHANNELS }) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = (input) => {
    calls.push(String(input));
    return Promise.resolve(json(answer));
  };
  const transport = new DirectTransport({
    scheme: slackOAuth,
    credential: { type: 'bearer', token: 'xoxb-test-token' },
    fetchImpl,
  });
  return { auth: stubAuth(transport, 'oauth2'), calls, http: new HttpClient() };
}

describe('slack.send_channel_message — the channel picker', () => {
  it('asks Slack for private channels too, and marks them apart from public ones', async () => {
    const { auth, http, calls } = slackAuth();
    const prop = sendChannelMessage.props.channel;
    if (typeof prop.options !== 'function') throw new Error('channel is not a live dropdown');

    const options = await prop.options({ auth, http, props: {} } as never);

    // A private channel is unreachable unless the picker asks for it.
    expect(calls[0]).toContain('types=public_channel%2Cprivate_channel');
    expect(options).toEqual([
      { label: '#social', value: 'C1' },
      { label: '🔒 #growth-listening', value: 'C2' },
    ]);
  });

  it('lists the channels one is in first, and marks the others', async () => {
    const channel = (id: string, name: string, more: Record<string, unknown>) => ({ id, name, ...more });
    const { auth, http } = slackAuth({
      ok: true,
      channels: [
        channel('C1', 'sales', { is_private: false, is_member: false }),
        channel('C2', 'team', { is_private: false, is_member: true }),
        channel('C3', 'office', { is_private: false, is_member: false }),
        channel('C4', 'leads', { is_private: true, is_member: true }),
      ],
    });
    const { options } = await sendChannelMessage.loadOptions('channel', { auth, http });
    expect(options.map(({ label }) => label)).toEqual([
      '#team',
      '🔒 #leads',
      '#sales (not joined)',
      '#office (not joined)',
    ]);
  });

  it('says in plain words what to do when the account is not in the channel', async () => {
    const { auth, http, calls } = slackAuth({ ok: false, error: 'not_in_channel' });
    const post = sendChannelMessage.execute({ auth, http, props: { channel: 'C1', text: 'Hello' } });
    await expect(post).rejects.toMatchObject({
      message:
        "Your Slack app isn't in that channel, so nothing was posted. Type /invite and the app's name there. If you connected with your own user token, join the channel yourself.",
      retryable: false,
      detail: { error: 'not_in_channel' },
    });
    expect(calls).toHaveLength(1);
  });

  it("keeps Slack's own code for any other refusal", async () => {
    const { auth, http } = slackAuth({ ok: false, error: 'is_archived' });
    const post = sendChannelMessage.execute({ auth, http, props: { channel: 'C1', text: 'Hello' } });
    await expect(post).rejects.toMatchObject({ message: 'Slack API error: is_archived' });
  });
});
