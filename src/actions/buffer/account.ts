import { defineAction } from '../../core/action';
import { bufferAuth, bufferGraphql } from './common';

/** Public type — a stable public catalog id. */
export const GET_ACCOUNT_TYPE = 'buffer.get_account';

/** Whose key it is. */
export interface BufferAccount {
  id: string;
  email: string;
  name?: string | null;
}

export const getAccount = defineAction({
  type: GET_ACCOUNT_TYPE,
  name: 'Get account',
  description: 'Get the name and email address of the Buffer account the key belongs to.',
  auth: bufferAuth,
  props: {},
  async run({ auth, http }): Promise<BufferAccount> {
    const { account } = await bufferGraphql<{ account: BufferAccount }>(
      http,
      auth,
      '{ account { id email name } }',
      {},
      { idempotent: true },
    );
    return account;
  },
});
