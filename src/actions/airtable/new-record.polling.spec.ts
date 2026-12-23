import type { NormalizedResponse } from '../../core/http/types';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { MemoryStore } from '../../testing/memory-store';
import { type AirtableRecordEvent, newRecord } from './new-record.polling';

const PROPS = { baseId: 'appXYZ123', tableId: 'Tasks' };

/** A real Airtable list-records envelope: `{ records: [{ id, createdTime, fields }] }`. */
const RECORDS_RESPONSE: NormalizedResponse = {
  status: 200,
  headers: {},
  data: {
    records: [
      {
        id: 'rec560UJdUtocSouk',
        createdTime: '2026-07-20T21:03:48.000Z',
        fields: { Name: 'Ada Lovelace', Status: 'Todo' },
      },
      {
        id: 'recwPQt8bnbG0eLcm',
        createdTime: '2026-07-20T22:15:10.000Z',
        fields: { Name: 'Alan Turing', Status: 'Done' },
      },
    ],
  },
};

/** A store as an earlier poll left it, before the items below were created. */
async function primedStore(): Promise<MemoryStore> {
  const store = new MemoryStore();
  await store.set('lastPolledAt', '2026-07-20T00:00:00.000Z');
  return store;
}

describe('airtable.new_record polling trigger', () => {
  it('the first poll only remembers what is there now: it starts nothing and reads no history', async () => {
    const transport = new FakeTransport(() => RECORDS_RESPONSE);
    const store = new MemoryStore();
    const before = Date.now();
    const { events } = await newRecord.runPoll({ auth: stubAuth(transport), props: PROPS, store });

    expect(events).toEqual([]);
    expect(transport.requests).toHaveLength(1);
    const formula = new URL(transport.requests[0]!.url).searchParams.get('filterByFormula') ?? '';
    const from = /DATETIME_PARSE\('(\S+) (\S+)'/.exec(formula);
    expect(Date.parse(`${from?.[1]}T${from?.[2]}Z`)).toBeGreaterThanOrEqual(before - 121_000);
    expect(store.snapshot().seen).toEqual(['rec560UJdUtocSouk', 'recwPQt8bnbG0eLcm']);
  });

  it('after the baseline, reads records created since the watermark and normalises them', async () => {
    const store = await primedStore();
    const transport = new FakeTransport(() => RECORDS_RESPONSE);
    const result = await newRecord.runPoll({ auth: stubAuth(transport), props: PROPS, store });

    // Oldest first, trimmed to the normalised event shape.
    expect(result.events).toEqual<AirtableRecordEvent[]>([
      {
        id: 'rec560UJdUtocSouk',
        createdTime: '2026-07-20T21:03:48.000Z',
        fields: { Name: 'Ada Lovelace', Status: 'Todo' },
        baseId: 'appXYZ123',
        tableId: 'Tasks',
      },
      {
        id: 'recwPQt8bnbG0eLcm',
        createdTime: '2026-07-20T22:15:10.000Z',
        fields: { Name: 'Alan Turing', Status: 'Done' },
        baseId: 'appXYZ123',
        tableId: 'Tasks',
      },
    ]);

    // The read is scoped by a creation-time formula against the right table.
    const sent = transport.requests[0];
    expect(sent?.method).toBe('GET');
    expect(sent?.url).toContain('https://api.airtable.com/v0/appXYZ123/Tasks');
    const formula = decodeURIComponent(sent?.url ?? '').replace(/\+/g, ' ');
    expect(formula).toContain("IS_AFTER(CREATED_TIME(), DATETIME_PARSE('");
    expect(formula).toContain("'YYYY-MM-DD HH:mm:ss')");
  });

  it('dedupes by record id — a record already emitted never fires twice', async () => {
    const store = await primedStore();
    const first = await newRecord.runPoll({
      auth: stubAuth(new FakeTransport(() => RECORDS_RESPONSE)),
      props: PROPS,
      store,
    });
    const second = await newRecord.runPoll({
      auth: stubAuth(new FakeTransport(() => RECORDS_RESPONSE)),
      props: PROPS,
      store,
    });
    expect(first.events.map((e) => e.id)).toEqual(['rec560UJdUtocSouk', 'recwPQt8bnbG0eLcm']);
    expect(second.events).toEqual([]);
  });
});
