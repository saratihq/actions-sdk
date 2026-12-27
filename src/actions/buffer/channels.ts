import { defineAction } from '../../core/action';
import { type BufferChannel, bufferAuth, listBufferChannels, remindsOnly } from './common';

/** Public type — a stable public catalog id. */
export const LIST_CHANNELS_TYPE = 'buffer.list_channels';

/** List every channel a post can go to; also underpins the channel picker of "Create post". */
export const listChannels = defineAction({
  type: LIST_CHANNELS_TYPE,
  name: 'List channels',
  description: 'List the social accounts and pages connected to Buffer.',
  auth: bufferAuth,
  props: {},
  async run({ auth, http }): Promise<{
    channels: Array<BufferChannel & { organization: string; remindsOnly: boolean }>;
    count: number;
  }> {
    const channels = await listBufferChannels(http, auth);
    return {
      channels: channels.map((channel) => ({ ...channel, remindsOnly: remindsOnly(channel) })),
      count: channels.length,
    };
  },
});
