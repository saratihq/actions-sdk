import { withEnv } from '../testing/loopback-server';
import {
  answerLimitBytes,
  jsonPieceCounter,
  responseLimitBytes,
  responsePieceLimit,
  STEP_OUTPUT_ENV,
} from './limits';

const MB = 1024 * 1024;

describe('limits', () => {
  it.each([
    [undefined, 4 * MB, 16 * MB, 2 * MB],
    ['', 4 * MB, 16 * MB, 2 * MB],
    ['1048576', MB, 4 * MB, MB / 2],
    [' 8388608 ', 8 * MB, 32 * MB, 4 * MB],
    ['1', 1, 4, 1],
    ['0', 16 * MB, Infinity, Infinity],
    ['-1', 4 * MB, 16 * MB, 2 * MB],
    ['many', 4 * MB, 16 * MB, 2 * MB],
  ])('follow what a step may return: %p', async (value, answer, response, pieces) => {
    await withEnv({ [STEP_OUTPUT_ENV]: value }, () => {
      expect([answerLimitBytes(), responseLimitBytes(), responsePieceLimit()]).toEqual([
        answer,
        response,
        pieces,
      ]);
      return Promise.resolve();
    });
  });
});

describe('jsonPieceCounter', () => {
  /** How many lists and objects it counts in `text`, given `size` bytes at a time. */
  const counted = (text: string, size = text.length): number => {
    const bytes = Buffer.from(text);
    for (let most = 0; ; most += 1) {
      const isOver = jsonPieceCounter(most);
      let over = false;
      for (let at = 0; at < bytes.length; at += size) over = isOver(bytes.subarray(at, at + size));
      if (!over) return most;
    }
  };

  it.each([
    ['1', 0],
    ['[]', 1],
    ['{"a":[1,{"b":[]}],"c":{}}', 5],
    ['["[{", "a\\"[", "\\\\", [], "é[", "\\\\\\"["]', 2],
  ])('counts those of %s, not what a text holds', (text, pieces) => {
    JSON.parse(text);
    for (const size of [1, 2, 3, 7, 100]) expect(counted(text, size)).toBe(pieces);
  });

  it('never stops JSON that a step could return', async () => {
    await withEnv({ [STEP_OUTPUT_ENV]: '1000' }, () => {
      expect(jsonPieceCounter()(Buffer.from('['.repeat(500) + ']'.repeat(500)))).toBe(false);
      expect(jsonPieceCounter()(Buffer.from('['.repeat(501) + ']'.repeat(501)))).toBe(true);
      return Promise.resolve();
    });
  });
});
