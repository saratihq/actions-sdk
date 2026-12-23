import { defineTrigger } from '../../core/trigger';
import { dropdown } from '../../core/props';
import { slackOAuth } from './common';
import { listSlackChannels, type SlackChannel } from './list-channels';

/** Public type for the polling trigger. */
export const NEW_CHANNEL_TYPE = 'slack.new_channel';

/** Holds the FULL set of channel ids seen so far, which earlier versions never cut. */
const KNOWN_CHANNELS_KEY = 'known_channel_ids';

/** Sits above `paginate`'s ~10k ceiling on purpose, so an oversized workspace errors loudly rather than truncating the known-set. */
const MAX_TRACKED_CHANNELS = 50_000;

/** Polling trigger — emits channels whose id is not in the persisted known-set; the first poll emits nothing. */
export const newChannel = defineTrigger({
  type: NEW_CHANNEL_TYPE,
  strategy: 'polling',
  name: 'New channel',
  description: 'Fires when a new channel appears in the workspace.',
  auth: slackOAuth,
  props: {
    types: dropdown<string, false>({
      label: 'Channel types',
      required: false,
      defaultValue: 'public_channel',
      options: [
        { label: 'Public channels', value: 'public_channel' },
        { label: 'Public and private', value: 'public_channel,private_channel' },
      ],
    }),
  },
  wholeList: true,
  startsSilent: true,
  memory: { name: KNOWN_CHANNELS_KEY, room: MAX_TRACKED_CHANNELS },
  poll({ auth, props, http }): Promise<SlackChannel[]> {
    // List order is NOT creation-time, so a fixed head window would miss new channels.
    return listSlackChannels(http, auth, {
      types: props.types ?? 'public_channel',
      maxItems: MAX_TRACKED_CHANNELS,
      anySize: true,
    });
  },
  dedupeKey: (channel) => channel.id,
});
