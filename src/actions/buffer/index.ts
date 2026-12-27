export {
  BUFFER_API_URL,
  bufferAuth,
  type BufferChannel,
  bufferGraphql,
  type BufferResponse,
  getBufferChannel,
  listBufferChannels,
  remindsOnly,
} from './common';
export { type BufferAccount, GET_ACCOUNT_TYPE, getAccount } from './account';
export { LIST_CHANNELS_TYPE, listChannels } from './channels';
export { type BufferPost, CREATE_POST_TYPE, createPost } from './posts';

import { getAccount } from './account';
import { listChannels } from './channels';
import { createPost } from './posts';

/** Every Buffer action, for catalog builds and registration. */
export const bufferActions = [createPost, listChannels, getAccount] as const;
