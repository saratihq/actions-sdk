import { catalogActions } from '../actions';
import { type LoopbackServer, startLoopbackServer, withAllowedHosts } from '../testing/loopback-server';
import type { AuthScheme, DirectCredential } from './auth';
import { ActionError } from './errors';
import type { FetchLike } from './http/types';
import { checkKey, type KeyCheck, type KeyVerdict } from './key-check';

interface Answer {
  status: number;
  data?: unknown;
}

const KEY = 'made-up-key-4711';

function schemeOf(app: string): AuthScheme {
  const action = catalogActions.find(({ type }) => type.startsWith(`${app}.`));
  if (!action) throw new Error(`no action of ${app}`);
  return action.auth;
}

const credentialFor = (scheme: AuthScheme): DirectCredential =>
  scheme.type === 'oauth2' ? { type: 'bearer', token: KEY } : { type: 'apiKey', value: KEY };

/** Asks `app` about a key, with a stand-in that answers `answer`, and says what was sent. */
async function ask(app: string, answer: Answer | Error) {
  const sent: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  const fetchImpl: FetchLike = (url, init) => {
    sent.push({ url: String(url), init });
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(
      new Response(answer.data === undefined ? '' : JSON.stringify(answer.data), {
        status: answer.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  const scheme = schemeOf(app);
  return { verdict: await checkKey(scheme, credentialFor(scheme), { fetchImpl }), sent };
}

/** What each app is asked, and what its documentation says it answers a wrong key and one with too few rights. */
const APPS: {
  app: string;
  url: string;
  header?: string;
  /** What it names as read; unset where that is whom the key belongs to. */
  reads?: string;
  good: unknown;
  wrong: Answer;
  limited: Answer;
}[] = [
  {
    app: 'airtable',
    url: 'https://api.airtable.com/v0/meta/whoami',
    good: { id: 'usrL2PNC5o3H4lBEi' },
    wrong: { status: 401, data: { error: { type: 'AUTHENTICATION_REQUIRED', message: 'required' } } },
    limited: { status: 403, data: { error: { type: 'INVALID_PERMISSIONS' } } },
  },
  {
    app: 'asana',
    url: 'https://app.asana.com/api/1.0/users/me?opt_fields=gid',
    good: { data: { gid: '12345' } },
    wrong: { status: 401, data: { errors: [{ message: 'Not Authorized' }] } },
    limited: { status: 403, data: { errors: [{ message: 'Forbidden' }] } },
  },
  {
    app: 'buffer',
    url: 'https://api.buffer.com/',
    reads: 'channels',
    good: { data: { account: { id: 'acc_1' } } },
    wrong: {
      status: 401,
      data: { errors: [{ message: 'Access token is not valid', extensions: { code: 'UNAUTHENTICATED' } }] },
    },
    limited: {
      status: 200,
      data: { data: null, errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }] },
    },
  },
  {
    app: 'calendly',
    url: 'https://api.calendly.com/users/me',
    good: { resource: { uri: 'https://api.calendly.com/users/AAA' } },
    wrong: { status: 401, data: { title: 'Unauthenticated' } },
    limited: { status: 403, data: { title: 'Permission Denied' } },
  },
  {
    app: 'hubspot',
    url: 'https://api.hubapi.com/crm/v3/owners?limit=1',
    reads: 'owners',
    good: { results: [] },
    wrong: { status: 401, data: { status: 'error', category: 'INVALID_AUTHENTICATION' } },
    limited: { status: 403, data: { status: 'error', category: 'MISSING_SCOPES' } },
  },
  {
    app: 'intercom',
    url: 'https://api.intercom.io/me',
    good: { type: 'admin', id: '1' },
    wrong: {
      status: 401,
      data: { type: 'error.list', errors: [{ code: 'unauthorized', message: 'Access Token Invalid' }] },
    },
    limited: { status: 401, data: { type: 'error.list', errors: [{ code: 'token_unauthorized' }] } },
  },
  {
    app: 'linear',
    url: 'https://api.linear.app/graphql',
    header: KEY,
    good: { data: { viewer: { id: 'u1' } } },
    wrong: {
      status: 400,
      data: { errors: [{ message: 'no', extensions: { type: 'authentication error', code: 'X' } }] },
    },
    limited: { status: 403, data: { errors: [{ message: 'no', extensions: { type: 'forbidden' } }] } },
  },
  {
    app: 'notion',
    url: 'https://api.notion.com/v1/users/me',
    good: { object: 'user', type: 'bot' },
    wrong: { status: 401, data: { code: 'unauthorized', message: 'API token is invalid.' } },
    limited: { status: 403, data: { code: 'restricted_resource' } },
  },
  {
    app: 'stripe',
    url: 'https://api.stripe.com/v1/balance',
    reads: 'the balance',
    good: { object: 'balance' },
    wrong: { status: 401, data: { error: { message: 'Invalid API Key provided: sk_test_***' } } },
    limited: { status: 403, data: { error: { type: 'invalid_request_error' } } },
  },
];

describe.each(APPS)('the key check of $app', ({ app, url, header, reads, good, wrong, limited }) => {
  it('asks once, at an address its key may go to, with the key as its steps send it', async () => {
    const { verdict, sent } = await ask(app, { status: 200, data: good });
    expect(verdict).toBe('accepted');
    expect(sent.map((request) => request.url)).toEqual([url]);
    const headers = sent[0]?.init?.headers as Record<string, string>;
    expect(new Headers(headers).get('authorization')).toBe(header ?? `Bearer ${KEY}`);
    if (app === 'notion') expect(new Headers(headers).get('notion-version')).toBeTruthy();
    if (app === 'intercom') expect(new Headers(headers).get('intercom-version')).toBeTruthy();
  });

  it('names what it reads where that is not whom the key belongs to', () => {
    expect(schemeOf(app)).toMatchObject({ keyCheck: { url } });
    expect((schemeOf(app) as { keyCheck?: KeyCheck }).keyCheck?.reads).toBe(reads);
  });

  it('tells a key the app refuses from one that lacks a right', async () => {
    expect((await ask(app, wrong)).verdict).toBe('refused');
    expect((await ask(app, { status: 401 })).verdict).toBe('refused');
    expect((await ask(app, limited)).verdict).toBe('limited');
  });

  it.each([429, 500, 503, 404, 400])(
    'says nothing about the key when the app answers %d, and asks no second time',
    async (status) => {
      const { verdict, sent } = await ask(app, { status, data: { message: 'x' } });
      expect(verdict).toBe('unknown');
      expect(sent).toHaveLength(1);
    },
  );

  it.each([
    ['a web page', '<!doctype html><title>Sign in</title>', 'text/html'],
    ['nothing', '', 'application/json'],
  ])(
    'says nothing about the key when a 200 carries %s instead of what the app answers',
    async (_what, body, type) => {
      const fetchImpl: FetchLike = () =>
        Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': type } }));
      const scheme = schemeOf(app);
      expect(await checkKey(scheme, credentialFor(scheme), { fetchImpl })).toBe('unknown');
    },
  );

  it('says nothing about the key when the app is not reached', async () => {
    const lost = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const { verdict, sent } = await ask(app, lost);
    expect(verdict).toBe('unknown');
    expect(sent).toHaveLength(1);
  });
});

describe('checkKey', () => {
  it('takes the word of a GraphQL answer for a wrong key, whatever its status and wherever it says so', async () => {
    const errors = [{ message: 'no' }, { message: 'no', extensions: { code: 'AUTHENTICATION_ERROR' } }];
    expect((await ask('linear', { status: 200, data: { errors } })).verdict).toBe('refused');
  });

  it('leaves a GraphQL answer that carries another error open, though its status is 200', async () => {
    const errors = [{ message: 'slow down', extensions: { code: 'RATELIMITED' } }];
    expect((await ask('linear', { status: 200, data: { errors } })).verdict).toBe('unknown');
  });

  it('has nothing to ask an app without a check', async () => {
    const { verdict, sent } = await ask('jira', { status: 200 });
    expect(verdict).toBeNull();
    expect(sent).toEqual([]);
  });

  describe('against a server on this machine', () => {
    let server: LoopbackServer;
    let answers = true;
    let redirectTo: string | undefined;
    beforeEach(async () => {
      answers = true;
      redirectTo = undefined;
      server = await startLoopbackServer((_req, res) => {
        if (redirectTo) res.writeHead(302, { location: redirectTo }).end();
        else if (answers) res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    afterEach(() => server.close());

    const check = (value: string): Promise<KeyVerdict | null> => {
      const origin = `http://127.0.0.1:${server.port}`;
      const keyCheck = { url: `${origin}/me` };
      const scheme: AuthScheme = { type: 'apiKey', origins: [origin], in: 'header', name: 'x-key', keyCheck };
      const credential: DirectCredential = { type: 'apiKey', value };
      return withAllowedHosts('127.0.0.1', () => checkKey(scheme, credential, { timeLimitMs: 300 }));
    };

    it('takes its answer', async () => {
      expect(await check(KEY)).toBe('accepted');
      expect(server.hits.map(({ headers }) => headers['x-key'])).toEqual([KEY]);
    });

    it.each([200, 401, 403])(
      'leaves open what another address answers it is sent on to: %d',
      async (status) => {
        const elsewhere = await startLoopbackServer((_req, res) => {
          res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
        });
        redirectTo = `http://127.0.0.1:${elsewhere.port}/me`;
        try {
          expect(await check(KEY)).toBe('unknown');
          expect(elsewhere.hits).toEqual([]);
        } finally {
          await elsewhere.close();
        }
      },
    );

    it('gives up when it does not answer in time', async () => {
      answers = false;
      const started = Date.now();
      expect(await check(KEY)).toBe('unknown');
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it.each(['••••••4711', 'two\nlines'])('refuses a key no request can carry: %j', async (value) => {
      expect(await check(value)).toBe('refused');
      expect(server.hits).toEqual([]);
    });
  });

  it('asks Linear for nothing but who the key belongs to', async () => {
    const { sent } = await ask('linear', { status: 200, data: { data: { viewer: { id: 'u1' } } } });
    expect(sent[0]?.init).toMatchObject({ method: 'POST', body: '{"query":"{ viewer { id } }"}' });
  });

  it('sends the key nowhere but to the addresses its scheme names', async () => {
    const scheme: AuthScheme = {
      type: 'apiKey',
      origins: ['https://api.example.com'],
      in: 'header',
      name: 'x-key',
      keyCheck: { url: 'https://elsewhere.example.net/me' },
    };
    const fetchImpl = jest.fn();
    await expect(checkKey(scheme, { type: 'apiKey', value: KEY }, { fetchImpl })).rejects.toThrow(
      ActionError,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
