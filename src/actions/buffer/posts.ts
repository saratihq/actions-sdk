import { defineAction } from '../../core/action';
import type { AuthHandle } from '../../core/auth';
import { ActionError } from '../../core/errors';
import type { HttpClient } from '../../core/http/client';
import type { JsonValue } from '../../core/http/types';
import { dateTime, dropdown, type DropdownOption, longText, shortText } from '../../core/props';
import {
  bufferAuth,
  type BufferChannel,
  bufferError,
  bufferGraphql,
  channelOptions,
  getBufferChannel,
  remindsOnly,
} from './common';
import { pictureLink, uploadPicture } from './pictures';

/** Public type — a stable public catalog id. */
export const CREATE_POST_TYPE = 'buffer.create_post';

/** A post as Buffer holds it. */
export interface BufferPost {
  id: string;
  text: string;
  /** `scheduled`, `sending`, `sent`, `needs_approval`, `draft` or `error`. */
  status: string;
  /** When it goes out; `null` when Buffer has not set a time. */
  dueAt?: string | null;
  /** `notification` where Buffer only reminds somebody to post by hand. */
  schedulingType?: string | null;
}

const NEXT_SLOT = 'addToQueue';
const AT_A_TIME = 'customScheduled';

const WHEN_OPTIONS: DropdownOption<string>[] = [
  { label: 'Next free slot in the queue', value: NEXT_SLOT },
  { label: 'First in the queue', value: 'shareNext' },
  { label: 'Now', value: 'shareNow' },
  { label: 'At a time', value: AT_A_TIME },
];

/** What these networks refuse a plain post without. */
const PLAIN_POST: Record<string, JsonValue> = {
  facebook: { facebook: { type: 'post' } },
  googlebusiness: { google: { type: 'whats_new' } },
  instagram: { instagram: { type: 'post', shouldShareToFeed: true } },
};

const CREATE_POST = `mutation CreatePost($input: CreatePostInput!) {
  createPost(input: $input) {
    __typename
    ... on PostActionSuccess { post { id text status dueAt schedulingType error { message } } }
    ... on MutationError { message }
  }
}`;

interface CreatePostAnswer {
  createPost: {
    __typename?: string;
    post?: BufferPost & { error?: { message?: string } | null };
    message?: string;
  };
}

const invalid = (message: string): ActionError =>
  new ActionError({ code: 'invalid_input', message, retryable: false });

/** `2027-01-15T09:00+04:00`, or as mails and feeds write it: `Fri, 15 Jan 2027 09:00:00 GMT`. */
const ZONED_TIME =
  /^(?:\d{4}-\d{2}-(?<day>\d{2})[T ]|(?:[a-z]{3}, ?)?(?<mailDay>\d{1,2}) [a-z]{3} \d{4} )\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)? ?(?:Z|UTC|GMT|(?<sign>[+-])(?<hours>\d{2}):?(?<minutes>\d{2}))$/i;

/** The moment a written time names; `undefined` when it isn't one, `null` when its month has no such day. */
function momentOf(time: string): Date | undefined | null {
  const parts = ZONED_TIME.exec(time)?.groups;
  const at = parts ? Date.parse(time) : Number.NaN;
  if (!parts || Number.isNaN(at)) return undefined;
  const ahead = (Number(parts.hours ?? 0) * 60 + Number(parts.minutes ?? 0)) * (parts.sign === '-' ? -1 : 1);
  // Date.parse turns February 30 into March 2, so the day is read back in the zone it was written in.
  const day = new Date(at + ahead * 60_000).getUTCDate();
  return day === Number(parts.day ?? parts.mailDay) ? new Date(at) : null;
}

/** The moment a post goes out; without its zone a time would mean another moment on every server. */
function dueAtOf(when: string, time: string | undefined): { dueAt?: string } {
  if (when === NEXT_SLOT && time) {
    throw invalid(
      'Time is set, but When is "Next free slot in the queue". Set When to "At a time", or empty Time.',
    );
  }
  if (when !== AT_A_TIME) return {};
  if (!time) throw invalid('Time is required when the post goes out at a time');
  const at = momentOf(time.trim());
  if (at === null) throw invalid(`Time names a day its month doesn't have: "${time}"`);
  if (!at) {
    throw invalid(
      `Time must be a date and a time with its time zone, such as 2027-01-15T09:00:00+04:00, not "${time}"`,
    );
  }
  return { dueAt: at.toISOString() };
}

/** Whether Buffer may have taken the post although no usable answer came back. */
const mayBeTaken = ({ code, status, detail }: ActionError): boolean =>
  (detail as { partial?: boolean } | undefined)?.partial === true ||
  code === 'transport_timeout' ||
  code === 'transport_interrupted' ||
  // An answer came, but nobody could read it.
  (status === 0 && (code === 'provider_error' || code === 'http_error')) ||
  status >= 500;

const notSent = (reason: string | undefined): ActionError =>
  new ActionError({
    code: 'provider_error',
    message: `Buffer has the post, but it didn't go out${reason ? `: ${reason.replace(/\.$/, '')}` : ''}. Look at it in Buffer before you send it again.`,
    status: 400,
    detail: { provider: 'buffer' },
  });

/** Sends the post once: Buffer has no key that tells a repeat from a new post. */
async function sendPost(http: HttpClient, auth: AuthHandle, input: JsonValue): Promise<BufferPost> {
  try {
    const { createPost: answer } = await bufferGraphql<CreatePostAnswer>(http, auth, CREATE_POST, { input });
    if (answer.post) {
      const { error, ...post } = answer.post;
      if (post.status === 'error') throw notSent(error?.message);
      return post;
    }
    const status = answer.message && answer.__typename !== 'UnexpectedError' ? 400 : 502;
    throw bufferError(answer.message ?? 'the answer held no post', status, answer.__typename);
  } catch (err) {
    if (!(err instanceof ActionError) || !mayBeTaken(err)) throw err;
    throw new ActionError({
      code: err.code,
      message: `${err.message.replace(/\.$/, '')}. Buffer may have taken the post all the same: look there before you send it again.`,
      status: err.status,
      retryable: false,
      detail: err.detail,
      cause: err,
    });
  }
}

/** Post to one channel. */
export const createPost = defineAction({
  type: CREATE_POST_TYPE,
  name: 'Create post',
  description:
    'Post to a social account or page through Buffer, such as a LinkedIn page. The post takes the next free slot of the queue unless you say when.',
  auth: bufferAuth,
  props: {
    channelId: dropdown<string, true>({
      label: 'Channel',
      description: 'Loaded live from your Buffer account.',
      required: true,
      options: ({ auth, http }) => channelOptions(http, auth),
    }),
    text: longText<true>({ label: 'Text', required: true }),
    when: dropdown<string>({
      label: 'When',
      required: false,
      options: WHEN_OPTIONS,
      defaultValue: NEXT_SLOT,
    }),
    time: dateTime({
      label: 'Time',
      description: 'Only for "At a time", with the time zone: 2027-01-15T09:00:00+04:00.',
      required: false,
    }),
    pictureUrl: shortText({
      label: 'Picture link',
      description:
        'A public link to an image, which Buffer fetches itself. Your key needs the permissions assets:read and assets:write.',
      required: false,
    }),
  },
  async run({ auth, http, props }): Promise<{ post: BufferPost; channel: BufferChannel }> {
    if (!props.text.trim()) throw invalid('Text is empty');
    const when = props.when ?? NEXT_SLOT;
    const dueAt = dueAtOf(when, props.time);
    const link = pictureLink(props.pictureUrl);
    const channel = await getBufferChannel(http, auth, props.channelId);
    const metadata = PLAIN_POST[channel.service];
    const picture = link && (await uploadPicture(http, auth, channel.organizationId, link));
    const post = await sendPost(http, auth, {
      channelId: channel.id,
      text: props.text,
      schedulingType: remindsOnly(channel) ? 'notification' : 'automatic',
      mode: when,
      ...dueAt,
      ...(metadata ? { metadata } : {}),
      ...(picture ? { assets: [{ image: { id: picture } }] } : {}),
    });
    return { post, channel };
  },
});
