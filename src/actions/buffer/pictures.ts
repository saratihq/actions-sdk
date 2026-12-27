import { type AuthHandle, redactorOf } from '../../core/auth';
import { ActionError, scrubText } from '../../core/errors';
import type { HttpClient } from '../../core/http/client';
import { sleep } from '../../core/http/retry';
import { bufferGraphql } from './common';

const UPLOAD_BY_LINK = 'https://uploads.buffer.com/uploads/url';

/** How long Buffer holds the request open for the picture; past that it answers that it is still fetching. */
const HOLD_SECONDS = 20;

/** Buffer gives a download that never started up to 30 seconds more. */
const TIMEOUT_MS = 60_000;

/** The wait before each look at a picture still on its way. */
const LOOK_AFTER_MS = [5_000, 10_000, 20_000];

const IMAGE_NAME = /[^/]+\.(?:jpe?g|jfif|png|webp|heic|heif|hif|avif|gif)$/i;

const ASSETS_QUERY = `query Assets($input: AssetsInput!) {
  assets(input: $input) { edges { node { id status type } } }
}`;

interface BufferAsset {
  id: string;
  /** `ready`, `processing` or `failed`. */
  status: string;
  type?: string;
}

type UploadAnswer = Partial<BufferAsset> & { error?: string };

const NOT_POSTED = "Buffer didn't take the picture, so nothing was posted";

const notPosted = (why: string, status: number, cause?: unknown): ActionError =>
  new ActionError({
    code: 'provider_error',
    message: `${NOT_POSTED}: ${why.replace(/\.$/, '')}.`,
    status,
    detail: { provider: 'buffer' },
    cause,
  });

const rightsMissing = (): ActionError =>
  new ActionError({
    code: 'provider_error',
    message: `${NOT_POSTED}. This key may not use pictures. Make one in Buffer (Settings → API) with all four permissions, connect it and disconnect the old one.`,
    status: 403,
    detail: { provider: 'buffer' },
  });

/** What the upload service says, which is JSON or plain text, but a web page when it is not the one answering. */
function wordsOf(data: unknown, status: number, auth: AuthHandle): string {
  const text = typeof data === 'string' ? data : (data as UploadAnswer | null)?.error;
  return typeof text === 'string' && text.trim() && !text.trim().startsWith('<')
    ? scrubText(text.trim(), redactorOf(auth)).slice(0, 300)
    : `HTTP ${status}`;
}

/** The link of a picture as the upload takes it; blank means a post without one. */
export function pictureLink(value: string | undefined): URL | undefined {
  if (!value?.trim()) return undefined;
  const link = URL.canParse(value.trim()) ? new URL(value.trim()) : undefined;
  if (link?.protocol === 'https:' || link?.protocol === 'http:') return link;
  throw new ActionError({
    code: 'invalid_input',
    message: 'Picture link must be a public link that starts with https://',
    retryable: false,
  });
}

async function startUpload(
  http: HttpClient,
  auth: AuthHandle,
  organizationId: string,
  link: URL,
): Promise<BufferAsset> {
  const { status, data } = await http
    .post<UploadAnswer | string | null>(UPLOAD_BY_LINK, {
      auth,
      headers: { prefer: `wait=${HOLD_SECONDS}` },
      // Buffer reads the format from the name; many links to photos carry none.
      body: {
        url: link.href,
        metadata: { filename: IMAGE_NAME.exec(link.pathname)?.[0] ?? 'picture.jpg', organizationId },
      },
      timeoutMs: TIMEOUT_MS,
      throwOnError: false,
    })
    .catch((err: unknown) => {
      throw err instanceof ActionError ? notPosted(err.message, err.status, err) : err;
    });
  const asset = typeof data === 'string' ? null : data;
  if (status === 403 && asset?.error === 'insufficient_scope') throw rightsMissing();
  if (status < 200 || status >= 300) throw notPosted(wordsOf(data, status, auth), status);
  if (!asset?.id || !asset.status) throw notPosted('the answer named no picture', 502);
  return { id: asset.id, status: asset.status, type: asset.type };
}

async function lookAgain(
  http: HttpClient,
  auth: AuthHandle,
  organizationId: string,
  id: string,
): Promise<BufferAsset | undefined> {
  try {
    const { assets } = await bufferGraphql<{ assets: { edges: { node: BufferAsset }[] } }>(
      http,
      auth,
      ASSETS_QUERY,
      { input: { organizationId, ids: [id] } },
      { idempotent: true },
    );
    return assets.edges.map(({ node }) => node).find((node) => node.id === id);
  } catch (err) {
    if (!(err instanceof ActionError)) throw err;
    throw err.status === 403 ? rightsMissing() : notPosted(err.message, err.status, err);
  }
}

/** Has Buffer fetch the picture behind a public link, and returns the id a post names it by. */
export async function uploadPicture(
  http: HttpClient,
  auth: AuthHandle,
  organizationId: string,
  link: URL,
): Promise<string> {
  let asset: BufferAsset | undefined = await startUpload(http, auth, organizationId, link);
  const { id } = asset;
  for (const wait of LOOK_AFTER_MS) {
    if (asset?.status !== 'processing') break;
    await sleep(wait);
    asset = await lookAgain(http, auth, organizationId, id);
  }
  if (asset?.status === 'processing')
    throw notPosted('it was still fetching the picture after a minute', 504);
  if (asset?.status !== 'ready') throw notPosted('it could not read the file behind the link', 422);
  if (asset.type !== undefined && asset.type !== 'image') {
    throw notPosted(`the link leads to a ${asset.type}, not to a picture`, 415);
  }
  return id;
}
