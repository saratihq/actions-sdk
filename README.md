# Sarati Actions SDK

A typed SDK for building **actions and triggers** for the Sarati automation platform.
Define an integration once — its inputs, auth, and run logic — and it runs the same whether
the user brings their own credentials or connects through a managed provider.

## Install

```sh
pnpm add @sarati/actions-sdk
```

Requires Node 22+.

## Quick start

```ts
import { defineAction, dropdown, longText } from '@sarati/actions-sdk';

export const sendChannelMessage = defineAction({
  type: 'slack.send_channel_message',
  name: 'Send message to a channel',
  description: 'Post a message to a Slack channel.',
  auth: slackOAuth,
  props: {
    channel: dropdown<string, true>({
      label: 'Channel',
      required: true,
      // Choices loaded live from the user's connection.
      options: async ({ auth, http }) => {
        const channels = await listSlackChannels(http, auth);
        return channels.map((c) => ({ label: `#${c.name}`, value: c.id }));
      },
    }),
    text: longText({ label: 'Message', required: true }),
  },
  async run({ auth, props, http }) {
    // The credential is injected at request time; action code never reads it.
    const res = await http.post('https://slack.com/api/chat.postMessage', {
      auth,
      body: { channel: props.channel, text: props.text },
    });
    return assertSlackOk(res.data);
  },
});
```

`props` inside `run` is fully inferred from the schema — no `any`.

## Concepts

- **Actions & triggers** — `defineAction` / `defineTrigger`. Triggers support two strategies:
  **polling** (with dedup + a watermark cursor) and **webhook** (handshake, signature
  verification, payload → events). A webhook trigger can register a real provider subscription
  per connection via `onEnable({ webhookUrl, secret })` and remove it via `onDisable(handle)`.
- **Prop schemas** — `shortText`, `longText`, `number`, `checkbox`, `dropdown` (static choices or
  an async `options({ auth, http })` loader), `multiSelect`, `json`, `file`, `dateTime`.
- **HTTP client** — auth injected through a pluggable transport, pagination helpers (cursor and
  `Link`-header), retry-with-backoff that honors `Retry-After` and idempotency, per-request
  timeouts, and error normalization to a single shape `{ status, message, retryable }`. Every
  failure is scrubbed of a direct connection's credential, in the spellings
  [the guide](https://github.com/saratihq/actions-sdk/blob/main/docs/writing-an-action.md#http-client)
  lists, and of any secret a host transport's `redact` names. A value a `custom` scheme derives
  from the credential (its own encoding, a signature) is not scrubbed.
- **Auth** — an action declares an `AuthScheme` and receives an opaque `AuthHandle`. The
  credential is resolved behind the handle and is never readable by action code, so the same
  action runs with direct (bring-your-own) or managed credentials with no branching. Each scheme
  declares the origins its credential may be sent to, and a request to any other origin is refused
  on both. On a direct connection a redirect never carries the credential to another origin either;
  on a managed connection the broker follows redirects itself.

See [`docs/writing-an-action.md`](docs/writing-an-action.md) and
[`docs/writing-a-trigger.md`](docs/writing-a-trigger.md) for full walkthroughs. Upgrading from 0.1? Read
[Upgrading to 0.2](https://github.com/saratihq/actions-sdk/blob/main/docs/writing-an-action.md#upgrading-to-02):
every credentialed scheme now declares `origins`. Upgrading from 0.2.0? Read
[Upgrading to 0.2.1](https://github.com/saratihq/actions-sdk/blob/main/docs/writing-an-action.md#upgrading-to-021):
errors leaving options loaders and triggers are now scrubbed copies.

## Private addresses

Every request on the direct transport (`createDirectAuth`) goes through `guardedFetch`, which
refuses a target that is not publicly routable: private, loopback, link-local (cloud metadata
included), carrier-grade NAT and reserved ranges, in every IPv6 spelling. Only `64:ff9b::/96` and
`64:ff9b:1::/96` are judged by the IPv4 address they carry; on a DNS64 network with another
local-use prefix, allowlist the hostnames you call. A hostname is judged on the very address the
connection then dials, with or without a proxy, and every redirect hop is judged again.

- **Errors:** a refused target is an `ActionError` with code `ssrf_blocked`. `unresolvable_host`
  means a name had to be judged and could not be resolved. A network failure is
  `transport_unreachable` when the request never left this machine, `transport_interrupted` when the
  connection broke once it may have gone out, and `transport_timeout` when no answer came in time;
  a non-idempotent request is not resent after either of the last two. `invalid_input` means the
  request could not be built (a bad header, a port fetch blocks), `http_error` that the far end did
  not answer with HTTP, and `provider_error` that a response body could not be decoded.
- **Letting a host in:** list it in `ORCHESTR_HTTP_ALLOWED_HOSTS`, comma-separated hostnames or IP
  addresses. An entry is matched after URL normalisation (`127.1` is `127.0.0.1`) and allows every
  port and scheme on that host, so an entry that names a port or scheme is ignored rather than
  widened, as is one that is not a host (a range, a wildcard, a path). Each ignored entry is
  reported once with `process.emitWarning`.
- **Proxies:** with Node's `NODE_USE_ENV_PROXY=1` (or `--use-env-proxy`) and `HTTP(S)_PROXY` set to
  an `http://` or `https://` proxy, requests go through it and `NO_PROXY` is honoured; a SOCKS proxy
  is refused as unsupported. The target is resolved and judged on this machine, and the tunnel is
  opened to that address (`CONNECT 93.184.215.14:443`), trying the next judged address if the proxy
  cannot reach one, with TLS still verified against the hostname. A proxy that filters destinations
  by domain name will refuse those tunnels: list the domains it should see in
  `ORCHESTR_HTTP_ALLOWED_HOSTS`, which sends them to the proxy by name, unjudged, leaving the proxy
  as the only control for them. The same applies to a name this machine cannot resolve, which is
  otherwise refused.
- **Timeouts:** a request sent through `HttpClient` waits for the server until its own timeout
  (`timeoutMs`, else the client's `defaultTimeoutMs`, 30 s unless set), however long that is.
  `guardedFetch` called on its own keeps undici's 300 s header and body timers, with or without a
  `signal`.
- **Ahead of time:** `guardUserUrl(url)` checks a URL without sending anything, for validating
  input on save.
- **Tests:** passing `fetchImpl` to `createDirectAuth` replaces `guardedFetch` and so switches
  the guard off.

## Limits

- **`STEP_OUTPUT_MAX_BYTES`:** the most text or JSON a step works out, in bytes. Unset, or not a
  number of 0 or more, it is 4 MB (4194304). Set it to what your host lets a step return.
- **Responses:** a step reads four times that as text or JSON, so 16 MB unless set, counted after
  decompression, and stops there with an error. All pages of a list together may hold as much.
- **Lists and objects:** one response, or all pages together, may hold one for every two bytes of that
  variable, so 2,097,152 unless set. _Convert Text to Json_ takes as many.
- **`0`:** no limit for a response, and 16 MB for what a step works out.
- **Files:** 25 MB each, read, made or downloaded, whatever the variable says.
- **Time and memory:** a step that uses a library or a pattern you typed runs in a Node process of its
  own, which has 5 seconds (60 for PDF and Excel files) and 512 MB. The host needs to let this
  package start processes, and two run at once, plus one for files.

## Included actions

Auth-free utility actions with zero runtime dependencies (Node built-ins only) — they run offline:

| App          | Actions                                      | App           | Actions                           |
| ------------ | -------------------------------------------- | ------------- | --------------------------------- |
| `http`       | `send_request`, `parse_url`                  | `crypto`      | hash, hmac, rsa, base64, password |
| `text`       | concat, replace, split, find, …              | `csv`         | csv ↔ json                        |
| `date`       | format, diff, add/subtract, …                | `xml`         | json → xml                        |
| `math`       | add, subtract, multiply, divide, mod, random | `data_mapper` | field mapping                     |
| `json`       | to-text, to-json, merge                      | `graphql`     | `send_request`                    |
| `hackernews` | `fetch_top_stories`                          | `binance`     | `fetch_crypto_pair_price`         |

Utility actions that use a vetted, permissively-licensed library (MIT/Apache/BSD/ISC only):

| App      | Actions                                                          | Library                                    |
| -------- | ---------------------------------------------------------------- | ------------------------------------------ |
| `pdf`    | extract text, page count, create, merge, split, stamp text/image | `pdf-lib`, `unpdf`                         |
| `qrcode` | `text_to_qrcode`                                                 | `qrcode`                                   |
| `text`   | markdown ↔ html, extract from html                               | `showdown`, `turndown`, `node-html-parser` |
| `json`   | `run_jsonata_query`                                              | `jsonata`                                  |
| `csv`    | `convert_excel_to_csv`                                           | `exceljs`                                  |
| `xml`    | `convert_xml_to_json`                                            | `fast-xml-parser`                          |

Plus reference provider actions and triggers for Slack and GitHub, and polling triggers
(`http.new_item`, `hackernews.new_story`, `rss.new_item`, `slack.new_channel`).

## Testing

```sh
pnpm test        # offline unit tests
pnpm test:live   # live smoke tests against real APIs (opt-in — see below)
pnpm check       # lint + format:check + typecheck + test
```

Live tests hit real APIs over the direct transport and self-skip unless opted in:

- `ORCHESTR_LIVE=1` — enable the live suites.
- The GitHub suites need only `ORCHESTR_LIVE=1` (they read a public repo unauthenticated).
- The AI suites (`generate_text`, and the agent model's tool round trip) additionally read a provider
  key per model they exercise (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`,
  `MISTRAL_API_KEY`); each provider self-skips when its key is unset.

## Releases

Published to npm as `@sarati/actions-sdk`, automated via semantic-release:

- **Stable** — a merge to `main` with a `feat:`/`fix:` commit cuts a new version (git tag + GitHub
  release with notes + npm `@latest`). `chore:`/`docs:` commits don't release.
- **Canary** — every push to `main` publishes `0.0.0-canary.<sha>` under the `@canary` dist-tag.
- **Prerelease** — pushes to the `next` branch publish under `@next`.

Released versions live in the git tags and [GitHub Releases](https://github.com/saratihq/actions-sdk/releases)
— the `version` in `package.json` is a placeholder, and each published tarball carries its own
`CHANGELOG.md`.

```sh
pnpm add @sarati/actions-sdk          # latest stable
pnpm add @sarati/actions-sdk@canary   # newest main build
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT — see [LICENSE.md](LICENSE.md).
