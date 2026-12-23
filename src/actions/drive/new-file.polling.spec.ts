import type { NormalizedResponse } from '../../core/http/types';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { MemoryStore } from '../../testing/memory-store';
import { type DriveFileEvent, newFile } from './new-file.polling';

const PROPS = { folderId: '0BwFolderId' };

/** A real Google Drive `files.list` response: `{ files: [{ id, name, mimeType, createdTime, ... }] }`. */
const FILES_RESPONSE: NormalizedResponse = {
  status: 200,
  headers: {},
  data: {
    kind: 'drive#fileList',
    incompleteSearch: false,
    files: [
      {
        kind: 'drive#file',
        id: '1AbCdEfGhIjKlMnOpQrStUvWxYz',
        name: 'Q3 Report.pdf',
        mimeType: 'application/pdf',
        createdTime: '2026-07-20T10:00:00.000Z',
        modifiedTime: '2026-07-20T10:00:00.000Z',
        webViewLink: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view',
        parents: ['0BwFolderId'],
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

describe('drive.new_file polling trigger', () => {
  it('the first poll only remembers what is there now: it starts nothing and reads no history', async () => {
    const transport = new FakeTransport(() => ({
      status: 200,
      headers: {},
      data: { files: [{ id: 'f1', createdTime: new Date().toISOString() }] },
    }));
    const store = new MemoryStore();
    const before = Date.now();
    const { events } = await newFile.runPoll({ auth: stubAuth(transport), props: PROPS, store });

    expect(events).toEqual([]);
    expect(transport.requests).toHaveLength(1);
    const from = /createdTime >= '([^']+)'/.exec(
      new URL(transport.requests[0]!.url).searchParams.get('q') ?? '',
    );
    expect(Date.parse(from?.[1] ?? '')).toBeGreaterThanOrEqual(before - 120_000);
    expect(store.snapshot().seen).toEqual(['f1']);
  });

  it('after the baseline, lists files created since the watermark and normalises them', async () => {
    const store = await primedStore();
    const transport = new FakeTransport(() => FILES_RESPONSE);
    const result = await newFile.runPoll({ auth: stubAuth(transport), props: PROPS, store });

    expect(result.events).toEqual<DriveFileEvent[]>([
      {
        id: '1AbCdEfGhIjKlMnOpQrStUvWxYz',
        name: 'Q3 Report.pdf',
        mimeType: 'application/pdf',
        createdTime: '2026-07-20T10:00:00.000Z',
        modifiedTime: '2026-07-20T10:00:00.000Z',
        webViewLink: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view',
        parents: ['0BwFolderId'],
      },
    ]);

    // The read is a createdTime-scoped, folder-scoped Drive query.
    const q = decodeURIComponent(transport.requests[0]?.url ?? '').replace(/\+/g, ' ');
    expect(q).toContain("createdTime >= '");
    expect(q).toContain('trashed = false');
    expect(q).toContain("'0BwFolderId' in parents");
    expect(q).toContain('orderBy=createdTime&');
    // Shared-drive files must fire the trigger too.
    expect(q).toContain('supportsAllDrives=true');
    expect(q).toContain('includeItemsFromAllDrives=true');
  });

  it('dedupes by file id — a file already emitted never fires twice', async () => {
    const store = await primedStore();
    const first = await newFile.runPoll({
      auth: stubAuth(new FakeTransport(() => FILES_RESPONSE)),
      props: PROPS,
      store,
    });
    const second = await newFile.runPoll({
      auth: stubAuth(new FakeTransport(() => FILES_RESPONSE)),
      props: PROPS,
      store,
    });
    expect(first.events.map((e) => e.id)).toEqual(['1AbCdEfGhIjKlMnOpQrStUvWxYz']);
    expect(second.events).toEqual([]);
  });
});
