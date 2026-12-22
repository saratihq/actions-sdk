import { withEnv } from '../testing/loopback-server';
import { answerLimitBytes, responseLimitBytes, STEP_OUTPUT_ENV } from './limits';

const MB = 1024 * 1024;

describe('limits', () => {
  it.each([
    [undefined, 4 * MB, 16 * MB],
    ['', 4 * MB, 16 * MB],
    ['1048576', MB, 4 * MB],
    [' 8388608 ', 8 * MB, 32 * MB],
    ['0', 16 * MB, Infinity],
    ['-1', 4 * MB, 16 * MB],
    ['many', 4 * MB, 16 * MB],
  ])('follow what a step may return: %p', async (value, answer, response) => {
    await withEnv({ [STEP_OUTPUT_ENV]: value }, () => {
      expect([answerLimitBytes(), responseLimitBytes()]).toEqual([answer, response]);
      return Promise.resolve();
    });
  });
});
