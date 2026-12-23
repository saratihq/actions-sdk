# Writing a trigger

A trigger starts a workflow when something happens at a provider. Set `strategy` to `'polling'` or
`'webhook'`.

## Polling triggers

Poll the provider on a schedule and return candidate items. The SDK drops ones already emitted
(by `dedupeKey`) and tracks the last-polled watermark for you.

```ts
import { defineTrigger, shortText, none } from '@sarati/actions-sdk';

export const newStory = defineTrigger({
  type: 'hackernews.new_story',
  name: 'New story',
  auth: none,
  props: { topic: shortText({ label: 'Topic' }) },
  strategy: 'polling',
  // ctx: { auth, props, http, store, pages, lastPolledAt? } — use lastPolledAt to bound the query.
  async poll({ props, http }) {
    return fetchStories(http, props.topic);
  },
  // Stable id per item, so one seen in a prior poll isn't re-emitted.
  dedupeKey: (story) => String(story.id),
});
```

A consumer runs one cycle with `runPoll({ auth, props, store })` and gets back only the new events
plus the advanced watermark. One cycle returns at most 100 of them, the oldest first, and says in `more`
whether others wait; the next cycles return those. Tell the SDK which are the oldest: give `createdAt`, or
`newestFirst: true` where the app lists the newest first and gives no time. Read every page: an item that
is cut off is never seen. If there has to be a limit, pass `whenCut: cut` to `paginate` with `maxPages`, or
call `cut` yourself: what was read still comes out, then the trigger goes on from now, and `leftOutAfter`
tells the consumer that some were left out. A thrown error would come back at every cycle. Where the list gives little more than ids, fill in each returned item with `load`.
`load` can answer `null` for an item that turns out not to count: it starts nothing and is not opened again.
With `startsSilent: true` the first cycle only remembers what is there; read from now on in it.

Ask for pages with `pages.size(100)`, 100 being the most the app allows. When an answer is too large to
read, the cycle runs again with pages half that size, down to a single item.

When the items carry the time they were created and the app can sort by it, give `pagesSince` instead
of `poll`, so that an import or a week offline loses nothing:

```ts
  // Items created at `since` (ms) or later, oldest first, one page per `yield`.
  async *pagesSince({ http, auth, since, pages }) {
    let after: string | undefined;
    do {
      const page = await listContacts(http, auth, { since, after, limit: pages.size(100) });
      yield page.contacts;
      after = page.next;
    } while (after);
  },
  createdAt: (contact) => Date.parse(contact.createdAt), // the time the pages are sorted by
  dedupeKey: (contact) => contact.id,
```

It reads no further than 100 new events take, and goes on from there. The first cycle only remembers what
is there. `since` lies a minute before the last cycle, since an app can list an item late: set `lagMs`
where it takes longer. Items from before `since` may come along; they are skipped.

When `poll` returns everything a list holds, however old (a sheet, a feed, every task), set
`wholeList: true` and read every page: with `maxItems`, items after that number would never be seen.
The SDK then remembers every item the list holds, up to 100,000, and refuses a longer list with a
reason. It keeps items that left the list too, up to 1,000 in all while the list is shorter than
that, so a list that once comes back empty or cut short starts nothing old. Without `createdAt`, new
items come in the list's order, or from the bottom up where the list puts them on top.

When a list can only be narrowed to what changed, an old item that is edited looks like a new one. Then
read it once in `learn`, which runs before `poll`: remember every key with `SeenKeys`, note in `store`
that it's done, and give `memory: { name: 'seen', room: 0 }`, so that no key is forgotten. See
`src/actions/asana/new-task.polling.ts`.

## Webhook triggers

Receive a provider callback, verify it, and turn it into events. A registered webhook also creates
and removes the provider-side subscription per connection.

```ts
import { defineTrigger, shortText, type WebhookRegistration } from '@sarati/actions-sdk';

export const newIssue = defineTrigger({
  type: 'github.new_issue',
  name: 'New issue',
  auth: githubToken,
  props: { repo: shortText({ label: 'Repository', required: true }) },
  strategy: 'webhook',
  // Register the subscription; return a handle the runtime persists.
  async onEnable({ http, auth, props, webhookUrl, secret }): Promise<WebhookRegistration> {
    const hook = await createRepoWebhook(http, auth, props.repo, webhookUrl, secret);
    return { subscriptionId: String(hook.id) };
  },
  // Remove it on disable; `registration` is the handle onEnable returned.
  async onDisable({ http, auth, props, registration }) {
    if (registration) await deleteRepoWebhook(http, auth, props.repo, registration.subscriptionId);
  },
  // Reject requests whose signature doesn't match. Return false to drop.
  verify: (request, secrets) => verifyHmac(request, secrets),
  // Transform an authentic request into zero or more events.
  onRequest: ({ request }) => extractIssueEvents(request.body),
  // Optional: dedup provider retries.
  dedupeKey: (event) => event.deliveryId,
});
```

Each `request` is `{ headers, body, rawBody? }` — use `rawBody` for signature checks. Always
`verify` before trusting the payload; test verification with known HMAC vectors in a `*.spec.ts`.

For **app-level** webhooks (one subscription for the whole app, e.g. Slack Events), omit
`onEnable`/`onDisable` and implement `handshake` (echo the provider's verification challenge),
`verify`, and `onRequest`.
