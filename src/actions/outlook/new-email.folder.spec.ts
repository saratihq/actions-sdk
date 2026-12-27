import { HttpClient } from '../../core/http/client';
import type { NormalizedRequest, NormalizedResponse } from '../../core/http/types';
import { resolveOptions } from '../../core/props';
import { FakeTransport, stubAuth } from '../../testing/fakes';
import { MemoryStore } from '../../testing/memory-store';
import { newEmail } from './new-email.polling';

interface Folder {
  id: string;
  displayName: string;
  /** The folder it is in; undefined at the top. */
  in?: string;
}

const PAGE = 10;
const answer = (status: number, data: unknown): NormalizedResponse => ({ status, headers: {}, data });

/** A mailbox's folders and one mail in each, as Graph gives them: one level a call, and at most ten a page here. */
function mailbox(folders: Folder[]) {
  let open = 0;
  let mostOpen = 0;
  const graph = (request: NormalizedRequest): NormalizedResponse => {
    const url = new URL(request.url);
    const [, id, what] = /^\/v1\.0\/me\/mailFolders(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(url.pathname) ?? [];
    const folder = folders.find((one) => one.id === decodeURIComponent(id ?? ''));
    if (id && !folder)
      return answer(404, { error: { code: 'ErrorItemNotFound', message: 'Not in the store.' } });
    if (what === 'messages') {
      const receivedDateTime = new Date().toISOString();
      return answer(200, {
        value: mails.includes(folder!.id) ? [{ id: `mail in ${folder!.id}`, receivedDateTime }] : [],
      });
    }
    const inside = folders.filter((one) => one.in === folder?.id);
    const skip = Number(url.searchParams.get('$skip') ?? 0);
    const next = new URL(url);
    next.searchParams.set('$skip', String(skip + PAGE));
    return answer(200, {
      value: inside.slice(skip, skip + PAGE).map(({ id: own, displayName }) => ({
        id: own,
        displayName,
        childFolderCount: folders.filter((one) => one.in === own).length,
      })),
      ...(skip + PAGE < inside.length ? { '@odata.nextLink': next.toString() } : {}),
    });
  };
  const mails: string[] = [];
  const transport = new FakeTransport(graph);
  const send = transport.send.bind(transport);
  transport.send = async (request) => {
    open += 1;
    mostOpen = Math.max(mostOpen, open);
    await new Promise((resolve) => setImmediate(resolve));
    open -= 1;
    return send(request);
  };
  return { folders, mails, transport, auth: stubAuth(transport), mostOpen: () => mostOpen };
}

const FOLDERS: Folder[] = [
  { id: 'inbox', displayName: 'Posteingang' },
  { id: 'sentitems', displayName: 'Gesendet' },
  { id: 'deleteditems', displayName: 'Papierkorb' },
  { id: 'f/1=', displayName: 'Invoices', in: 'inbox' },
  { id: 'f2', displayName: '2026', in: 'f/1=' },
  { id: 'f3', displayName: 'Projects' },
  { id: 'f4', displayName: 'Invoices', in: 'f3' },
];

describe('the folder of outlook.new_email', () => {
  const picked = async (box: ReturnType<typeof mailbox>) =>
    (await resolveOptions(newEmail.props.folder, { auth: box.auth, http: new HttpClient() })).options;

  it('is picked from all folders, nested ones named with those they are in', async () => {
    expect(await picked(mailbox(FOLDERS))).toEqual([
      { label: 'Gesendet', value: 'sentitems' },
      { label: 'Papierkorb', value: 'deleteditems' },
      { label: 'Posteingang', value: 'inbox' },
      { label: 'Posteingang / Invoices', value: 'f/1=' },
      { label: 'Posteingang / Invoices / 2026', value: 'f2' },
      { label: 'Projects', value: 'f3' },
      { label: 'Projects / Invoices', value: 'f4' },
    ]);
  });

  it('is found on a later page too, and Outlook never gets more than four requests at once', async () => {
    const many = Array.from({ length: 25 }, (_, i) => [
      { id: `p${i}`, displayName: `Parent ${i}` },
      { id: `c${i}`, displayName: 'Child', in: `p${i}` },
    ]).flat();
    const box = mailbox([...FOLDERS, ...many]);
    const options = await picked(box);
    expect(options).toHaveLength(57);
    expect(options).toContainEqual({ label: 'Parent 24 / Child', value: 'c24' });
    expect(box.mostOpen()).toBe(4);
  });

  it('is not one of the deleted ones, which are in the trash', async () => {
    const deleted: Folder[] = [
      { id: 'gone', displayName: 'Gone', in: 'deleteditems' },
      { id: 'gone too', displayName: 'Below', in: 'gone' },
    ];
    expect(await picked(mailbox([...FOLDERS, ...deleted]))).toHaveLength(FOLDERS.length);
  });

  const check = async (box: ReturnType<typeof mailbox>, folder?: string): Promise<string[]> => {
    const store = new MemoryStore();
    await store.set('lastPolledAt', new Date(Date.now() - 60_000).toISOString());
    const { events } = await newEmail.runPoll({ auth: box.auth, props: folder ? { folder } : {}, store });
    return events.map(({ id }) => id);
  };

  it('is the only one watched, and the inbox unless another one is picked', async () => {
    const box = mailbox(FOLDERS);
    box.mails.push('inbox', 'f/1=', 'f2');
    expect(await check(box)).toEqual(['mail in inbox']);
    expect(await check(box, 'f/1=')).toEqual(['mail in f/1=']);
    expect(box.transport.requests).toHaveLength(2);
  });

  it('may stay empty: that is no error, and costs one request more', async () => {
    const box = mailbox(FOLDERS);
    expect(await check(box, 'f2')).toEqual([]);
    expect(box.transport.requests).toHaveLength(2);
    expect(await check(box)).toEqual([]);
    expect(box.transport.requests).toHaveLength(3);
  });

  it.each([
    { how: 'deleted for good', left: FOLDERS.filter(({ id }) => id !== 'f2') },
    { how: 'in the trash', left: FOLDERS.map((f) => (f.id === 'f2' ? { ...f, in: 'deleteditems' } : f)) },
    {
      how: 'in a folder in the trash',
      left: FOLDERS.map((f) => (f.id === 'f/1=' ? { ...f, in: 'deleteditems' } : f)),
    },
  ])('says so when it is $how, instead of watching nothing', async ({ left }) => {
    await expect(check(mailbox(left), 'f2')).rejects.toThrow(
      /folder this trigger watches .*Choose another folder/,
    );
  });

  it('is not blamed for a failure of the inbox', async () => {
    const box = mailbox(FOLDERS.filter(({ id }) => id !== 'inbox'));
    await expect(check(box)).rejects.toMatchObject({
      code: 'http_error',
      message: 'HTTP 404: Not in the store.',
    });
  });

  it('is not blamed for a failure that has nothing to do with it', async () => {
    const auth = stubAuth(new FakeTransport(() => answer(403, {})));
    const store = new MemoryStore();
    await expect(newEmail.runPoll({ auth, props: { folder: 'f2' }, store })).rejects.toMatchObject({
      code: 'http_error',
      message: 'HTTP 403',
    });
  });
});
