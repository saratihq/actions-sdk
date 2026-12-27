import { createDirectAuth } from '../../core/auth-factories';
import { ActionError } from '../../core/errors';
import { HttpClient } from '../../core/http/client';
import type { NormalizedRequest, NormalizedResponse } from '../../core/http/types';
import { FakeTransport, fakeResponse, stubAuth } from '../../testing/fakes';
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
const POST = {
  id: 'post_1',
  text: 'Hello',
  status: 'scheduled',
  dueAt: null,
  schedulingType: 'automatic',
};
const UPLOADS = 'https://uploads.buffer.com/uploads/url';

const answer = (data: unknown, status = 200): NormalizedResponse => ({ status, headers: {}, data });
const looked = (asset?: Record<string, unknown>) =>
  answer({ data: { assets: { edges: asset ? [{ node: asset }] : [] } } });

/** Buffer that answers the upload with `upload`, and each later look at the picture with the next of `looks`. */
function buffer(upload: () => NormalizedResponse, looks: Array<() => NormalizedResponse> = []) {
  const left = [...looks];
  const transport = new FakeTransport((req) => {
    if (req.url === UPLOADS) return upload();
    const { query } = req.body as { query: string };
    if (query.includes('channel(')) return answer({ data: { channel: PAGE } });
    if (query.includes('assets(')) return left.shift()!();
    return answer({ data: { createPost: { __typename: 'PostActionSuccess', post: POST } } });
  });
  const sent = (part: string): NormalizedRequest[] =>
    transport.requests.filter((req) => (req.body as { query?: string }).query?.includes(part));
  return {
    run: (pictureUrl: string) =>
      createPost.execute({
        auth: stubAuth(transport, 'apiKey'),
        http: new HttpClient(),
        props: { channelId: 'ch_page', text: 'Hello', pictureUrl },
      }),
    transport,
    uploads: () => transport.requests.filter(({ url }) => url === UPLOADS),
    looks: () => sent('assets('),
    posts: () => sent('mutation'),
  };
}

const ready = () => answer({ id: 'as_1', type: 'image', mimeType: 'image/png', status: 'ready' });
const processing = () => answer({ id: 'as_1', status: 'processing' }, 202);
const LINK = 'https://example.com/pictures/launch.png?size=large';

/** Runs the post while the clock moves on, and gives its result or the error it failed with. */
async function outcome(run: Promise<unknown>): Promise<unknown> {
  const settled = run.then(
    (value) => value,
    (err: unknown) => err,
  );
  await jest.advanceTimersByTimeAsync(120_000);
  return settled;
}

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

describe('buffer.create_post with a picture', () => {
  it('has Buffer fetch the picture first, then names it in the post', async () => {
    const stand = buffer(ready);
    expect(await outcome(stand.run(LINK))).toMatchObject({ post: { id: 'post_1' } });

    expect(stand.uploads()).toHaveLength(1);
    expect(stand.uploads()[0]).toMatchObject({
      method: 'POST',
      headers: { prefer: 'wait=20' },
      body: { url: LINK, metadata: { filename: 'launch.png', organizationId: 'org_1' } },
    });
    expect((stand.posts()[0]!.body as unknown as { variables: { input: unknown } }).variables.input).toEqual({
      channelId: 'ch_page',
      text: 'Hello',
      schedulingType: 'automatic',
      mode: 'addToQueue',
      assets: [{ image: { id: 'as_1' } }],
    });
  });

  it.each([
    ['https://example.com/a/b.JPEG', 'b.JPEG'],
    ['https://images.example.com/photo-174?fm=webp', 'picture.jpg'],
    ['https://example.com/', 'picture.jpg'],
    ['https://example.com/show.php', 'picture.jpg'],
  ])('names the file behind %s %s', async (link, filename) => {
    const stand = buffer(ready);
    await outcome(stand.run(link));
    expect(stand.uploads()[0]!.body).toMatchObject({ metadata: { filename } });
  });

  it('reads nothing back that a key may lack the right to, since the post is out by then', async () => {
    const stand = buffer(ready);
    await outcome(stand.run(LINK));
    expect((stand.posts()[0]!.body as unknown as { query: string }).query).not.toContain('assets');
  });

  it.each(['', '  '])('posts the text alone when the link is %j', async (link) => {
    const stand = buffer(ready);
    await outcome(stand.run(link));
    expect(stand.uploads()).toEqual([]);
    expect(stand.posts()).toHaveLength(1);
    expect(JSON.stringify(stand.posts()[0]!.body)).not.toContain('"assets":');
  });

  it.each(['launch.png', 'ftp://example.com/a.png', 'data:image/png;base64,AAAA', 'file:///a.png'])(
    'asks Buffer nothing when the link is %s',
    async (link) => {
      const stand = buffer(ready);
      expect(await outcome(stand.run(link))).toMatchObject({
        code: 'invalid_input',
        message: 'Picture link must be a public link that starts with https://',
      });
      expect(stand.transport.requests).toEqual([]);
    },
  );

  it('waits for a picture that is still on its way', async () => {
    const stand = buffer(processing, [
      () => looked({ id: 'as_1', status: 'processing', type: 'image' }),
      () => looked({ id: 'as_1', status: 'ready', type: 'image' }),
    ]);
    expect(await outcome(stand.run(LINK))).toMatchObject({ post: { id: 'post_1' } });
    expect(stand.looks()).toHaveLength(2);
    expect(stand.posts()).toHaveLength(1);
  });

  const scope = () =>
    answer({ error: 'insufficient_scope', requiredScopes: ['assets:write'], grantedScopes: [] }, 403);
  const refused = (code: string) => () =>
    answer({ data: null, errors: [{ message: 'Forbidden', extensions: { code } }] });
  const still = () => looked({ id: 'as_1', status: 'processing', type: 'image' });
  const rights =
    'nothing was posted. This key may not use pictures. Make one in Buffer (Settings → API) with all four permissions, connect it and disconnect the old one.';
  it.each<[string, () => NormalizedResponse, Array<() => NormalizedResponse>, string]>([
    ['the key may not upload', scope, [], rights],
    ['the key may not read what it uploaded', processing, [refused('FORBIDDEN')], rights],
    ['the key lacks the scope to read it', processing, [refused('INSUFFICIENT_SCOPE')], rights],
    [
      'the site refuses the download',
      () => answer({ error: "This site doesn't allow downloading this file (it answered 403)." }, 422),
      [],
      "This site doesn't allow downloading this file (it answered 403).",
    ],
    ['the account is not in the organization', () => answer('Not a member', 403), [], 'Not a member'],
    ['the service is down', () => answer('<html>Bad gateway</html>', 502), [], 'HTTP 502'],
    ['the upload names no picture', () => answer({}), [], 'the answer named no picture'],
    [
      'the file cannot be read',
      processing,
      [() => looked({ id: 'as_1', status: 'failed' })],
      'could not read the file',
    ],
    ['the picture is gone', processing, [() => looked()], 'could not read the file'],
    ['it is a video', () => answer({ id: 'as_1', type: 'video', status: 'ready' }), [], 'leads to a video'],
    ['it never arrives', processing, [still, still, still], 'still fetching the picture after a minute'],
  ])('posts nothing when %s', async (_why, upload, looks, words) => {
    const stand = buffer(upload, looks);
    const err = (await outcome(stand.run(LINK))) as ActionError;
    expect(err).toBeInstanceOf(ActionError);
    expect(err.message).toMatch(/^Buffer didn't take the picture, so nothing was posted[:.] .*[^.]\.$/);
    expect(err.message).toContain(words);
    expect(stand.posts()).toEqual([]);
    expect(stand.uploads()).toHaveLength(1);
  });

  it('posts nothing when the upload is lost on the way', async () => {
    const stand = buffer(() => {
      throw new ActionError({ code: 'transport_timeout', message: 'request timed out', retryable: true });
    });
    expect(await outcome(stand.run(LINK))).toMatchObject({
      message: "Buffer didn't take the picture, so nothing was posted: request timed out.",
    });
    expect(stand.uploads()).toHaveLength(1);
    expect(stand.posts()).toEqual([]);
  });

  it('shows no part of the key where the refusal is cut', async () => {
    const value = 'secret-key-of-the-bakery';
    const auth = createDirectAuth(
      bufferAuth,
      { type: 'apiKey', value },
      {
        fetchImpl: (url) =>
          Promise.resolve(
            String(url) === UPLOADS
              ? fakeResponse(400, `${'x'.repeat(290)}${value}`, { 'content-type': 'text/plain' })
              : fakeResponse(200, JSON.stringify({ data: { channel: PAGE } }), {
                  'content-type': 'application/json',
                }),
          ),
      },
    );
    const run = createPost.execute({
      auth,
      props: { channelId: 'ch_page', text: 'Hello', pictureUrl: LINK },
    });
    const { message } = (await outcome(run)) as ActionError;
    expect(message).toMatch(/xxx\[redacted\]?\.$/);
  });

  it('sends the key to Buffer’s two addresses and nowhere else', async () => {
    const origins = new Set<string>();
    const auth = createDirectAuth(
      bufferAuth,
      { type: 'apiKey', value: 'k-1' },
      {
        fetchImpl: (url, init) => {
          origins.add(new URL(String(url)).origin);
          const body = String(init?.body);
          const data = body.includes('mutation')
            ? { data: { createPost: { __typename: 'PostActionSuccess', post: POST } } }
            : body.includes('channel(')
              ? { data: { channel: PAGE } }
              : ready().data;
          return Promise.resolve(
            fakeResponse(200, JSON.stringify(data), { 'content-type': 'application/json' }),
          );
        },
      },
    );
    await outcome(
      createPost.execute({ auth, props: { channelId: 'ch_page', text: 'Hello', pictureUrl: LINK } }),
    );
    expect([...origins].sort()).toEqual(['https://api.buffer.com', 'https://uploads.buffer.com']);
    expect(bufferAuth.origins).toEqual(['https://api.buffer.com', 'https://uploads.buffer.com']);
  });
});
