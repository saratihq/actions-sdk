import { createDirectAuth } from '../../core/auth-factories';
import { ActionError, transportFailure } from '../../core/errors';
import { HttpClient } from '../../core/http/client';
import type { NormalizedRequest, NormalizedResponse } from '../../core/http/types';
import { FakeTransport, fakeResponse, stubAuth } from '../../testing/fakes';
import { getAccount } from './account';
import { listChannels } from './channels';
import { bufferAuth, type BufferChannel } from './common';
import { createPost } from './posts';

const PAGE: BufferChannel = {
  id: 'ch_page',
  name: 'sarati',
  displayName: 'Sarati',
  descriptor: 'LinkedIn Page',
  service: 'linkedin',
  type: 'page',
  organizationId: 'org_1',
  isDisconnected: false,
  isLocked: false,
  isQueuePaused: false,
};
const channel = (over: Partial<BufferChannel>): BufferChannel => ({ ...PAGE, ...over });

const POST = {
  id: 'post_1',
  text: 'Hello',
  status: 'scheduled',
  dueAt: '2027-01-15T05:00:00.000Z',
  schedulingType: 'automatic',
};
const made = { __typename: 'PostActionSuccess', post: POST };

const answer = (data: unknown, status = 200): NormalizedResponse => ({ status, headers: {}, data });
const refusal = (code: string, message: string, status = 200) =>
  answer({ data: null, errors: [{ message, path: ['createPost'], extensions: { code } }] }, status);

interface Asked {
  query: string;
  variables: { input: Record<string, unknown> };
}
const asked = (req: NormalizedRequest): Asked => req.body as unknown as Asked;

/** Buffer with `channels`, answering a new post with `created`. */
function buffer(
  options: {
    organizations?: { id: string; name: string }[];
    channels?: BufferChannel[];
    created?: () => NormalizedResponse;
  } = {},
) {
  const { organizations = [{ id: 'org_1', name: 'Acme' }], channels = [PAGE] } = options;
  const created = options.created ?? (() => answer({ data: { createPost: made } }));
  const transport = new FakeTransport((req) => {
    const { query, variables } = asked(req);
    if (query.includes('organizations')) return answer({ data: { account: { organizations } } });
    if (query.includes('channels(')) {
      const { organizationId } = variables.input;
      return answer({ data: { channels: channels.filter((c) => c.organizationId === organizationId) } });
    }
    if (query.includes('channel(')) {
      const found = channels.find(({ id }) => id === variables.input.id);
      return found ? answer({ data: { channel: found } }) : refusal('NOT_FOUND', 'Channel not found');
    }
    return created();
  });
  const posts = () => transport.requests.filter((req) => asked(req).query.startsWith('mutation'));
  return { auth: stubAuth(transport, 'apiKey'), http: new HttpClient(), transport, posts };
}

const props = { channelId: 'ch_page', text: 'Hello' };

async function failure(run: Promise<unknown>): Promise<ActionError> {
  const err = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(err instanceof ActionError)) throw new Error(`expected an ActionError, got ${String(err)}`);
  return err;
}

describe('buffer.create_post', () => {
  it('queues the text on a LinkedIn page and returns the post with its channel', async () => {
    const { auth, http, posts } = buffer();

    const out = await createPost.execute({ auth, http, props });

    expect(out).toEqual({ post: POST, channel: PAGE });
    expect(posts().map((req) => asked(req).variables.input)).toEqual([
      { channelId: 'ch_page', text: 'Hello', schedulingType: 'automatic', mode: 'addToQueue' },
    ]);
  });

  it('asks for the message of every kind of refusal', async () => {
    const { auth, http, posts } = buffer();
    await createPost.execute({ auth, http, props });
    expect(asked(posts()[0]!).query).toContain('... on MutationError { message }');
  });

  it.each(['shareNext', 'shareNow'])('sends "%s" as it was picked, without a time', async (when) => {
    const { auth, http, posts } = buffer();
    await createPost.execute({ auth, http, props: { ...props, when, time: '2027-01-15T09:00:00Z' } });
    expect(asked(posts()[0]!).variables.input).toMatchObject({ mode: when });
    expect(asked(posts()[0]!).variables.input).not.toHaveProperty('dueAt');
  });

  it.each([
    ['2027-01-15T09:00:00+04:00', '2027-01-15T05:00:00.000Z'],
    ['2027-01-15T09:00Z', '2027-01-15T09:00:00.000Z'],
    ['2027-01-15T09:00:00.000Z', '2027-01-15T09:00:00.000Z'],
    ['Fri, 15 Jan 2027 09:00:00 GMT', '2027-01-15T09:00:00.000Z'],
    ['2 Mar 2027 23:30 -0500', '2027-03-03T04:30:00.000Z'],
    ['2028-02-29T00:30:00+04:00', '2028-02-28T20:30:00.000Z'],
  ])('posts at a time: %s goes out as %s', async (time, dueAt) => {
    const { auth, http, posts } = buffer();
    await createPost.execute({ auth, http, props: { ...props, when: 'customScheduled', time } });
    expect(asked(posts()[0]!).variables.input).toMatchObject({ mode: 'customScheduled', dueAt });
  });

  it.each([
    [undefined, /^Time is required/],
    ['', /^Time is required/],
    ['2027-01-15T09:00:00', /time zone/],
    ['2027-01-15', /time zone/],
    ['tomorrow at nine', /time/i],
    ['2027-13-45T09:00:00Z', /time/i],
    ['01/02/2027 09:00 GMT', /time zone, such as/],
    ['2027/01/15 09:00:00+04:00', /time zone, such as/],
    ['2027-02-30T09:00:00+04:00', /^Time names a day its month doesn't have: "2027-02-30/],
    ['2027-02-29T23:30:00-05:00', /^Time names a day its month doesn't have/],
    ['30 Feb 2027 09:00:00 GMT', /^Time names a day its month doesn't have/],
  ])('asks Buffer nothing when the time is %p', async (time, message) => {
    const { auth, http, transport } = buffer();
    const err = await failure(
      createPost.execute({ auth, http, props: { ...props, when: 'customScheduled', time } }),
    );
    expect(err).toMatchObject({ code: 'invalid_input', message: expect.stringMatching(message) });
    expect(transport.requests).toEqual([]);
  });

  it.each([undefined, 'addToQueue'])(
    'refuses a time beside the next free slot, When being %p',
    async (when) => {
      const { auth, http, transport } = buffer();
      const time = '2027-01-15T09:00:00+04:00';
      const err = await failure(createPost.execute({ auth, http, props: { ...props, when, time } }));
      expect(err).toMatchObject({
        code: 'invalid_input',
        message:
          'Time is set, but When is "Next free slot in the queue". Set When to "At a time", or empty Time.',
      });
      expect(transport.requests).toEqual([]);
    },
  );

  it('refuses an empty text before it asks Buffer', async () => {
    const { auth, http, transport } = buffer();
    const err = await failure(createPost.execute({ auth, http, props: { ...props, text: ' \n' } }));
    expect(err).toMatchObject({ code: 'invalid_input', message: 'Text is empty' });
    expect(transport.requests).toEqual([]);
  });

  it.each([
    ['instagram', 'profile', 'notification'],
    ['facebook', 'group', 'notification'],
    ['instagram', 'business', 'automatic'],
    ['facebook', 'page', 'automatic'],
    ['linkedin', 'profile', 'automatic'],
    ['twitter', 'profile', 'automatic'],
  ])('a post to %s, %s, is %s', async (service, type, schedulingType) => {
    const { auth, http, posts } = buffer({ channels: [channel({ service, type })] });
    await createPost.execute({ auth, http, props });
    expect(asked(posts()[0]!).variables.input).toMatchObject({ schedulingType });
  });

  it.each([
    ['facebook', { facebook: { type: 'post' } }],
    ['googlebusiness', { google: { type: 'whats_new' } }],
    ['instagram', { instagram: { type: 'post', shouldShareToFeed: true } }],
  ])('names the kind of post %s asks for', async (service, metadata) => {
    const { auth, http, posts } = buffer({ channels: [channel({ service, type: 'business' })] });
    await createPost.execute({ auth, http, props });
    expect(asked(posts()[0]!).variables.input).toMatchObject({ metadata });
  });

  it.each([
    ['InvalidInputError', 'Post text is longer than 3000 characters'],
    ['LimitReachedError', 'You have reached the limit of 10 scheduled posts'],
    ['UnauthorizedError', 'You may not post to this channel'],
    ['RestProxyError', 'Whoops, that one is a duplicate'],
    ['AKindAddedLater', 'Something new'],
  ])('fails in Buffer’s own words when a 200 carries %s', async (__typename, message) => {
    const { auth, http, posts } = buffer({
      created: () => answer({ data: { createPost: { __typename, message } } }),
    });
    const err = await failure(createPost.execute({ auth, http, props }));
    expect(err).toMatchObject({ code: 'provider_error', message: `Buffer: ${message}`, retryable: false });
    expect(posts()).toHaveLength(1);
  });

  it.each([
    ['UNAUTHENTICATED', 401],
    ['UNAUTHORIZED', 401],
    ['FORBIDDEN', 403],
    ['INSUFFICIENT_SCOPE', 403],
    ['RATE_LIMIT_EXCEEDED', 429],
    ['GRAPHQL_VALIDATION_FAILED', 400],
  ])('fails when a 200 carries the error %s', async (code, status) => {
    const { auth, http, posts } = buffer({ created: () => refusal(code, 'No.') });
    const err = await failure(createPost.execute({ auth, http, props }));
    expect(err).toMatchObject({ message: 'Buffer: No.', status });
    expect(posts()).toHaveLength(1);
  });

  it('says in Buffer’s words that the plan’s requests are used up', async () => {
    const { auth, http, posts } = buffer({
      created: () =>
        refusal('RATE_LIMIT_EXCEEDED', 'Too many requests from this client. Please try again later.', 429),
    });
    const err = await failure(createPost.execute({ auth, http, props }));
    expect(err).toMatchObject({
      status: 429,
      message: 'Buffer: Too many requests from this client. Please try again later.',
    });
    expect(posts()).toHaveLength(1);
  });

  const lost = (code: 'transport_timeout' | 'transport_interrupted') => () => {
    throw new ActionError({ code, message: 'the connection broke', retryable: true });
  };
  const unreadable = (cause: Partial<NodeJS.ErrnoException>) => () => {
    throw transportFailure('https://api.buffer.com', Object.assign(new Error('bad'), cause), 'response');
  };
  it.each<[string, () => NormalizedResponse]>([
    ['a timeout', lost('transport_timeout')],
    ['an answer that cannot be unpacked', unreadable({ code: 'Z_DATA_ERROR' })],
    ['an answer that is not HTTP', unreadable({ name: 'HTTPParserError' })],
    ['a connection lost on the way', lost('transport_interrupted')],
    ['a 502 with a web page', () => answer('<html>Bad gateway</html>', 502)],
    ['a 200 with a web page', () => answer('<html>Hello</html>')],
    ['a 200 without a result', () => answer({ data: {} })],
    ['a 200 without a post', () => answer({ data: { createPost: { __typename: 'PostActionSuccess' } } })],
    [
      'a post whose answer the key may not read',
      () =>
        answer({
          data: null,
          errors: [
            {
              message: 'Missing posts:read',
              path: ['createPost', 'post'],
              extensions: { code: 'INSUFFICIENT_SCOPE' },
            },
          ],
        }),
    ],
    ['Buffer’s own unexpected error', () => refusal('UNEXPECTED', 'Something went wrong.')],
    [
      'an unexpected error as the result',
      () => answer({ data: { createPost: { __typename: 'UnexpectedError', message: 'Oops.' } } }),
    ],
  ])('sends the post once after %s, and says to look in Buffer first', async (_name, created) => {
    const { auth, http, posts } = buffer({ created });
    const err = await failure(createPost.execute({ auth, http, props }));
    expect(posts()).toHaveLength(1);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(
      /[^.]\. Buffer may have taken the post all the same: look there before you send it again\.$/,
    );
  });

  it.each([
    [{ message: 'LinkedIn refused the page.' }, ': LinkedIn refused the page'],
    [null, ''],
  ])('fails when the post comes back as failed, with the reason %p', async (error, reason) => {
    const { auth, http, posts } = buffer({
      created: () => answer({ data: { createPost: { ...made, post: { ...POST, status: 'error', error } } } }),
    });
    const err = await failure(createPost.execute({ auth, http, props }));
    expect(err).toMatchObject({
      message: `Buffer has the post, but it didn't go out${reason}. Look at it in Buffer before you send it again.`,
      retryable: false,
    });
    expect(posts()).toHaveLength(1);
  });

  it('takes a post that was made as made, though a part of it could not be read', async () => {
    const { auth, http } = buffer({
      created: () =>
        answer({
          data: { createPost: { ...made, post: { ...POST, dueAt: null } } },
          errors: [{ message: 'dueAt failed', extensions: { code: 'UNEXPECTED' } }],
        }),
    });
    const out = await createPost.execute({ auth, http, props });
    expect(out.post.id).toBe('post_1');
  });

  it('posts nothing when the channel is gone', async () => {
    const { auth, http, posts } = buffer();
    const err = await failure(createPost.execute({ auth, http, props: { ...props, channelId: 'gone' } }));
    expect(err).toMatchObject({ status: 404, message: 'Buffer: Channel not found' });
    expect(posts()).toEqual([]);
  });

  it('sends the key as a bearer token, and only to Buffer', async () => {
    const sent: { url: string; authorization?: string }[] = [];
    const auth = createDirectAuth(
      bufferAuth,
      { type: 'apiKey', value: 'k-1' },
      {
        fetchImpl: (url, init) => {
          sent.push({
            url: String(url),
            authorization: (init?.headers as Record<string, string>).authorization,
          });
          const data = String(init?.body).includes('mutation') ? { createPost: made } : { channel: PAGE };
          return Promise.resolve(
            fakeResponse(200, JSON.stringify({ data }), { 'content-type': 'application/json' }),
          );
        },
      },
    );
    await createPost.execute({ auth, props });
    expect(new Set(sent.map(({ url }) => new URL(url).origin))).toEqual(new Set(['https://api.buffer.com']));
    expect(sent.map(({ authorization }) => authorization)).toEqual(['Bearer k-1', 'Bearer k-1']);
  });
});

describe('the channel picker', () => {
  const options = async (stand: ReturnType<typeof buffer>) =>
    (await createPost.loadOptions('channelId', { auth: stand.auth, http: stand.http })).options;

  it('names each channel with what it is', async () => {
    expect(await options(buffer())).toEqual([{ label: 'Sarati (LinkedIn Page)', value: 'ch_page' }]);
  });

  it('says which only remind and which lost their connection, and leaves out the locked ones', async () => {
    const channels = [
      channel({
        id: 'a',
        displayName: null,
        descriptor: 'Instagram Profile',
        service: 'instagram',
        type: 'profile',
      }),
      channel({ id: 'b', isDisconnected: true }),
      channel({ id: 'c', isLocked: true }),
    ];
    expect(await options(buffer({ channels }))).toEqual([
      { label: 'sarati (Instagram Profile, reminder only)', value: 'a' },
      { label: 'Sarati (LinkedIn Page, reconnect it in Buffer)', value: 'b' },
    ]);
  });

  it('names the organization where there are several', async () => {
    const organizations = [
      { id: 'org_1', name: 'Acme' },
      { id: 'org_2', name: 'Side project' },
    ];
    const channels = [PAGE, channel({ id: 'z', organizationId: 'org_2' })];
    expect((await options(buffer({ organizations, channels }))).map(({ label }) => label)).toEqual([
      'Sarati (LinkedIn Page, Acme)',
      'Sarati (LinkedIn Page, Side project)',
    ]);
  });
});

describe('the check of a key', () => {
  it.each(['UNAUTHENTICATED', 'UNAUTHORIZED'])('takes %s as a wrong key, whatever the status', (code) => {
    const errors = [{ message: 'Access token is not valid', extensions: { code } }];
    for (const status of [200, 401])
      expect(bufferAuth.keyCheck?.verdictOf?.(status, { errors })).toBe('refused');
  });

  it.each(['FORBIDDEN', 'INSUFFICIENT_SCOPE'])('takes %s as a key that lacks a right', (code) => {
    const errors = [{ message: 'Missing scope', extensions: { code } }];
    expect(bufferAuth.keyCheck?.verdictOf?.(200, { errors })).toBe('limited');
  });
});

describe('buffer.get_account', () => {
  it('names whose key it is', async () => {
    const account = { id: 'acc_1', email: 'nina@example.com', name: 'Nina' };
    const transport = new FakeTransport(() => answer({ data: { account } }));
    const props = {};
    expect(
      await getAccount.execute({ auth: stubAuth(transport, 'apiKey'), http: new HttpClient(), props }),
    ).toEqual(account);
    expect(transport.requests.map((req) => asked(req).query)).toEqual(['{ account { id email name } }']);
  });
});

describe('buffer.list_channels', () => {
  it('lists the channels of every organization, the locked ones too', async () => {
    const organizations = [
      { id: 'org_1', name: 'Acme' },
      { id: 'org_2', name: 'Side project' },
    ];
    const group = channel({
      id: 'g',
      organizationId: 'org_2',
      service: 'facebook',
      type: 'group',
      isLocked: true,
    });
    const { auth, http } = buffer({ organizations, channels: [PAGE, group] });
    expect(await listChannels.execute({ auth, http, props: {} })).toEqual({
      channels: [
        { ...PAGE, organization: 'Acme', remindsOnly: false },
        { ...group, organization: 'Side project', remindsOnly: true },
      ],
      count: 2,
    });
  });

  it('sends a read again after a lost connection', async () => {
    let calls = 0;
    const transport = new FakeTransport(() => {
      calls += 1;
      if (calls === 1) {
        throw new ActionError({ code: 'transport_interrupted', message: 'lost', retryable: true });
      }
      return answer({ data: { account: { organizations: [] } } });
    });
    const http = new HttpClient({ retry: { baseDelayMs: 1 } });
    const out = await listChannels.execute({ auth: stubAuth(transport, 'apiKey'), http, props: {} });
    expect(out).toEqual({ channels: [], count: 0 });
    expect(calls).toBe(2);
  });
});
