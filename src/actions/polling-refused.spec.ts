import type { TriggerStore } from '../core/trigger';
import { FakeTransport, stubAuth } from '../testing/fakes';
import { MemoryStore } from '../testing/memory-store';
import { newFile } from './dropbox/new-file.polling';
import { newContact } from './hubspot/new-contact.polling';
import { newConversation } from './intercom/new-conversation.polling';
import { newPage } from './notion/new-page.polling';

const READS = [
  { trigger: newContact, props: {}, answer: { results: [] } },
  { trigger: newConversation, props: {}, answer: { conversations: [] } },
  { trigger: newPage, props: { databaseId: 'd1' }, answer: { results: [], has_more: false } },
  { trigger: newFile, props: { path: '' }, answer: { cursor: 'c1', entries: [], has_more: false } },
];

describe.each(READS)('$trigger.type — refused for asking too often', ({ trigger, props, answer }) => {
  it('asks again within the same check, since a read may be repeated', async () => {
    const statuses: number[] = [];
    const transport = new FakeTransport(() => {
      const status = statuses.length % 2 === 0 ? 429 : 200;
      statuses.push(status);
      return {
        status,
        headers: { 'retry-after': '0' },
        data: status === 200 ? answer : { message: 'slow down' },
      };
    });
    const store: TriggerStore = new MemoryStore();
    for (let check = 0; check < 2; check += 1) {
      await expect(trigger.runPoll({ auth: stubAuth(transport), props, store })).resolves.toMatchObject({
        events: [],
      });
    }
    expect(statuses).toEqual([429, 200, 429, 200]);
  });
});
