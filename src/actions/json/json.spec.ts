import { FakeTransport, stubAuth } from '../../testing/fakes';
import type { JsonValue } from '../../core/http/types';
import { STEP_OUTPUT_ENV } from '../../core/limits';
import { withEnv } from '../../testing/loopback-server';
import { convertJsonToText, convertTextToJson, jsonActions, mergeJson, runJsonataQuery } from './index';

const noAuth = stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data: {} })));

describe('json actions', () => {
  it('serialises a value to text, pretty and compact', async () => {
    expect(await convertJsonToText.execute({ auth: noAuth, props: { data: { a: 1 } } })).toEqual({
      result: '{"a":1}',
    });
    const pretty = await convertJsonToText.execute({ auth: noAuth, props: { data: { a: 1 }, pretty: true } });
    expect(pretty.result).toBe('{\n  "a": 1\n}');
  });

  it('parses valid JSON and rejects invalid JSON', async () => {
    expect(await convertTextToJson.execute({ auth: noAuth, props: { text: '[1,2,3]' } })).toEqual({
      result: [1, 2, 3],
    });
    await expect(convertTextToJson.execute({ auth: noAuth, props: { text: '{bad}' } })).rejects.toMatchObject(
      { code: 'invalid_input' },
    );
  });

  it('shallow- and deep-merges objects', async () => {
    expect(
      await mergeJson.execute({ auth: noAuth, props: { json1: { a: 1, b: 2 }, json2: { b: 3, c: 4 } } }),
    ).toEqual({ result: { a: 1, b: 3, c: 4 } });

    const deep = await mergeJson.execute({
      auth: noAuth,
      props: { json1: { nested: { x: 1, y: 2 } }, json2: { nested: { y: 9, z: 3 } }, deep: true },
    });
    expect(deep).toEqual({ result: { nested: { x: 1, y: 9, z: 3 } } });

    const shallow = await mergeJson.execute({
      auth: noAuth,
      props: { json1: { nested: { x: 1 } }, json2: { nested: { z: 3 } } },
    });
    expect(shallow).toEqual({ result: { nested: { z: 3 } } });
  });

  it('rejects merging non-objects', async () => {
    await expect(
      mergeJson.execute({ auth: noAuth, props: { json1: [1], json2: { a: 1 } } }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('runs a JSONata query that filters and maps', async () => {
    const data = [
      { status: 'active', name: 'Ann', age: 30 },
      { status: 'off', name: 'Bob', age: 5 },
      { status: 'active', name: 'Cy', age: 41 },
    ];
    const filtered = await runJsonataQuery.execute({
      auth: noAuth,
      props: { data, query: '$[status="active"].name' },
    });
    expect(filtered.result).toEqual(['Ann', 'Cy']);

    const aggregated = await runJsonataQuery.execute({
      auth: noAuth,
      props: { data, query: '$sum(age)' },
    });
    expect(aggregated.result).toBe(76);
  });

  it('returns null when a JSONata query matches nothing', async () => {
    const out = await runJsonataQuery.execute({
      auth: noAuth,
      props: { data: [{ a: 1 }], query: '$[b=2]' },
    });
    expect(out.result).toBeNull();
  });

  it('rejects an invalid JSONata expression', async () => {
    await expect(
      runJsonataQuery.execute({ auth: noAuth, props: { data: {}, query: '$[' } }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('exposes four actions, all json.* typed', () => {
    expect(jsonActions).toHaveLength(4);
    for (const action of jsonActions) expect(action.type.startsWith('json.')).toBe(true);
  });

  it.each([
    ['foo(', 'Expected ")" before end of expression'],
    ['$sqrt(-1)', 'The sqrt function cannot be applied to a negative number: -1'],
    ['$error("mine")', 'mine'],
  ])('says what is wrong with the JSONata query %s', async (query, reason) => {
    await expect(runJsonataQuery.execute({ auth: noAuth, props: { data: {}, query } })).rejects.toMatchObject(
      {
        code: 'invalid_input',
        retryable: false,
        message: `JSONata query failed: ${reason}`,
      },
    );
  });

  it('answers null for a JSONata query that finds nothing', async () => {
    expect(await runJsonataQuery.execute({ auth: noAuth, props: { data: {}, query: 'a' } })).toEqual({
      result: null,
    });
  });

  it('gives a JSONata query a time limit', async () => {
    const query = '( $f := function($x){ $f($x + 1) }; $f(1) )';
    await expect(runJsonataQuery.execute({ auth: noAuth, props: { data: {}, query } })).rejects.toMatchObject(
      {
        code: 'invalid_input',
        retryable: false,
        message: 'This query took too long. Make it simpler, or give it less data.',
      },
    );
  });

  it('refuses text with more lists and objects than a step can read', async () => {
    const parse = (pieces: number): Promise<unknown> =>
      convertTextToJson.execute({ auth: noAuth, props: { text: `[${'{},'.repeat(pieces - 2)}{}]` } });
    await withEnv({ [STEP_OUTPUT_ENV]: '2000' }, async () => {
      expect(await parse(1_000)).toMatchObject({ result: expect.any(Array) as unknown });
      await expect(parse(1_001)).rejects.toMatchObject({
        code: 'invalid_input',
        retryable: false,
        message:
          'This text holds more than 1,000 lists and objects, the most a step can read. Give it less data.',
      });
    });
  });

  it('refuses to indent more than a step may return', async () => {
    let data: JsonValue = new Array<number>(1_000).fill(1);
    for (let depth = 0; depth < 1_000; depth += 1) data = [data];
    const text = await convertJsonToText.execute({ auth: noAuth, props: { data, pretty: true, indent: 2 } });
    expect(text.result.length).toBeGreaterThan(2_000_000);
    await expect(
      convertJsonToText.execute({ auth: noAuth, props: { data, pretty: true, indent: 4 } }),
    ).rejects.toMatchObject({
      code: 'invalid_input',
      message: 'This JSON gives more than 4 MB. Make it return less, or give it less data.',
    });
  });
});
