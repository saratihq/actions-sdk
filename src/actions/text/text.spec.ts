import childProcess from 'node:child_process';

import { FakeTransport, stubAuth } from '../../testing/fakes';
import {
  concat,
  defaultValue,
  extractFromHtml,
  find,
  findAll,
  htmlToMarkdown,
  jsonToAsciiTable,
  markdownToHtml,
  replace,
  setText,
  slugify,
  split,
  stripHtml,
  textActions,
} from './index';

const noAuth = stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data: {} })));

describe('text actions', () => {
  it('hands on a text exactly as it was written, and asks for one', async () => {
    const text = '  Bakeries with more than one shop.\n\n"Rye" & <wheat>, $& {{1}}\n';
    expect(await setText.execute({ auth: noAuth, props: { text } })).toEqual({ result: text });
    await expect(setText.execute({ auth: noAuth, props: {} })).rejects.toMatchObject({
      code: 'invalid_input',
      message: 'required prop "text" is missing',
    });
  });

  it('concatenates values with a separator', async () => {
    // Returns the joined string directly (a bare string) — not `{ result }`.
    expect(await concat.execute({ auth: noAuth, props: { texts: ['a', 'b', 'c'], separator: '-' } })).toBe(
      'a-b-c',
    );
    expect(await concat.execute({ auth: noAuth, props: { texts: [1, 2, 3] } })).toBe('123');
  });

  it('rejects a non-array concat input', async () => {
    await expect(concat.execute({ auth: noAuth, props: { texts: 'not-an-array' } })).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });

  it('replaces literally and by regex', async () => {
    expect(
      await replace.execute({ auth: noAuth, props: { text: 'a.b.c', find: '.', replacement: '_' } }),
    ).toEqual({ result: 'a_b_c' });
    expect(
      await replace.execute({
        auth: noAuth,
        props: { text: 'foo123bar', find: '\\d+', replacement: '#', useRegex: true },
      }),
    ).toEqual({ result: 'foo#bar' });
  });

  it('surfaces an invalid regex as invalid_input', async () => {
    await expect(
      replace.execute({ auth: noAuth, props: { text: 'x', find: '(', replacement: '', useRegex: true } }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('splits by a delimiter', async () => {
    expect(await split.execute({ auth: noAuth, props: { text: 'a,b,c', delimiter: ',' } })).toEqual({
      result: ['a', 'b', 'c'],
    });
  });

  it('finds first and all matches', async () => {
    expect(await find.execute({ auth: noAuth, props: { text: 'the cat sat', pattern: 'at' } })).toEqual({
      found: true,
      index: 5,
      match: 'at',
    });
    expect(await find.execute({ auth: noAuth, props: { text: 'abc', pattern: 'z' } })).toEqual({
      found: false,
      index: -1,
      match: null,
    });
    expect(
      await findAll.execute({ auth: noAuth, props: { text: 'a1b2c3', pattern: '\\d', useRegex: true } }),
    ).toEqual({ matches: ['1', '2', '3'], count: 3 });
  });

  it('slugifies text (diacritics + punctuation)', async () => {
    expect(await slugify.execute({ auth: noAuth, props: { text: 'Héllo, World!' } })).toEqual({
      slug: 'hello-world',
    });
  });

  it('falls back to a default when input is empty', async () => {
    expect(await defaultValue.execute({ auth: noAuth, props: { text: '  ', default: 'fallback' } })).toEqual({
      result: 'fallback',
    });
    expect(await defaultValue.execute({ auth: noAuth, props: { text: 'kept', default: 'x' } })).toEqual({
      result: 'kept',
    });
  });

  it('strips html tags and decodes entities', async () => {
    const out = await stripHtml.execute({
      auth: noAuth,
      props: { html: '<p>Hello&nbsp;<b>World</b> &amp; more</p><script>evil()</script>' },
    });
    expect(out.text).toBe('Hello World & more');
  });

  it('renders a JSON array of objects as an ascii table', async () => {
    const out = await jsonToAsciiTable.execute({
      auth: noAuth,
      props: {
        data: [
          { name: 'Ann', age: 30 },
          { name: 'Bob', age: 5 },
        ],
      },
    });
    expect(out.table).toContain('name');
    expect(out.table).toContain('Ann');
    expect(out.table.split('\n').length).toBeGreaterThanOrEqual(5);
  });

  it('converts markdown to HTML honouring options', async () => {
    const out = await markdownToHtml.execute({
      auth: noAuth,
      props: { markdown: '# Title\n\nHello **world**' },
    });
    expect(out.html).toContain('<h1');
    expect(out.html).toContain('<strong>world</strong>');
  });

  it('shifts the minimum header level and rejects out-of-range levels', async () => {
    const out = await markdownToHtml.execute({
      auth: noAuth,
      props: { markdown: '# Title', headerLevelStart: 3 },
    });
    expect(out.html).toContain('<h3');
    await expect(
      markdownToHtml.execute({ auth: noAuth, props: { markdown: '# x', headerLevelStart: 9 } }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('converts HTML to markdown and strips scripts', async () => {
    const out = await htmlToMarkdown.execute({
      auth: noAuth,
      props: { html: '<h1>Title</h1><p>Hello <strong>world</strong></p><script>alert(1)</script>' },
    });
    expect(out.markdown).toContain('Title');
    expect(out.markdown).toContain('**world**');
    expect(out.markdown).not.toContain('alert(1)');
  });

  it('round-trips markdown → HTML → markdown', async () => {
    const markdown = '# Heading\n\nA paragraph with **bold** text.';
    const html = (await markdownToHtml.execute({ auth: noAuth, props: { markdown } })).html;
    const back = (await htmlToMarkdown.execute({ auth: noAuth, props: { html } })).markdown;
    expect(back).toContain('Heading');
    expect(back).toContain('**bold**');
  });

  it('extracts the title, links, and headings from HTML', async () => {
    const html =
      '<html><head><title>Doc</title></head><body>' +
      '<a href="/a">A</a><a href="/b">B</a><h1>H1</h1><h2>H2</h2></body></html>';
    const title = await extractFromHtml.execute({ auth: noAuth, props: { html, target: 'title' } });
    expect(title.result).toBe('Doc');

    const links = await extractFromHtml.execute({
      auth: noAuth,
      props: {
        html,
        target: 'links',
        extractionType: 'attribute',
        attributeName: 'href',
        returnMultiple: true,
      },
    });
    expect(links.result).toEqual(['/a', '/b']);

    const headings = await extractFromHtml.execute({
      auth: noAuth,
      props: { html, target: 'headings', returnMultiple: true },
    });
    expect(headings.result).toEqual(['H1', 'H2']);
  });

  it('supports a custom selector and returns null on no match', async () => {
    const html = '<div class="price">$9.99</div>';
    const hit = await extractFromHtml.execute({
      auth: noAuth,
      props: { html, target: 'custom', selector: '.price' },
    });
    expect(hit.result).toBe('$9.99');

    const miss = await extractFromHtml.execute({
      auth: noAuth,
      props: { html, target: 'custom', selector: '.missing' },
    });
    expect(miss.result).toBeNull();
  });

  it('rejects a custom target with no selector and an attribute type with no name', async () => {
    await expect(
      extractFromHtml.execute({ auth: noAuth, props: { html: '<p>x</p>', target: 'custom' } }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      extractFromHtml.execute({
        auth: noAuth,
        props: { html: '<a href="/x">y</a>', target: 'links', extractionType: 'attribute' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('exposes thirteen actions, all text.* typed', () => {
    expect(textActions).toHaveLength(13);
    for (const action of textActions) expect(action.type.startsWith('text.')).toBe(true);
  });
});

describe('text actions that run in a process of their own', () => {
  const spawn = jest.spyOn(childProcess, 'spawn');
  beforeEach(() => spawn.mockClear());

  const text = 'a1b2';
  const long = 'a'.repeat(1_000_000);
  it.each([
    [
      'a pattern in replace',
      replace,
      { text, find: '\\d', replacement: '$&$&', useRegex: true },
      { result: 'a11b22' },
    ],
    [
      'a pattern in find',
      find,
      { text, pattern: '\\d', useRegex: true },
      { found: true, index: 1, match: '1' },
    ],
    [
      'a pattern in find all',
      findAll,
      { text, pattern: '\\d', useRegex: true },
      { matches: ['1', '2'], count: 2 },
    ],
    [
      'a long search',
      find,
      { text: long, pattern: `${'a'.repeat(100)}b` },
      { found: false, index: -1, match: null },
    ],
    ['a long split', split, { text: long, delimiter: `${'a'.repeat(100)}b` }, { result: [long] }],
    [
      'a replacement that can grow',
      replace,
      { text: `${long}b`, find: 'b', replacement: 'c'.repeat(50) },
      { result: `${long}${'c'.repeat(50)}` },
    ],
    ['HTML to text', stripHtml, { html: '<b>x</b> &amp; y' }, { text: 'x & y' }],
    ['HTML extraction', extractFromHtml, { html: '<title>T</title>' }, { result: 'T' }],
    ['Markdown', markdownToHtml, { markdown: '*x*' }, { html: '<p><em>x</em></p>' }],
  ] as const)('%s', async (_label, action, props, expected) => {
    expect(await action.execute({ auth: noAuth, props })).toEqual(expected);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('leaves a short plain search and a short slug where they are', async () => {
    await replace.execute({ auth: noAuth, props: { text, find: 'a', replacement: 'x' } });
    await find.execute({ auth: noAuth, props: { text, pattern: 'B', caseInsensitive: true } });
    await findAll.execute({ auth: noAuth, props: { text, pattern: '.' } });
    await split.execute({ auth: noAuth, props: { text, delimiter: '1' } });
    await slugify.execute({ auth: noAuth, props: { text } });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('gives a pattern a time limit', async () => {
    const props = { text: `${'a'.repeat(40)}!`, find: '^(a+)+$', replacement: '', useRegex: true };
    await expect(replace.execute({ auth: noAuth, props })).rejects.toMatchObject({
      code: 'invalid_input',
      retryable: false,
      message: 'This pattern took too long. Make it simpler, or give it less data.',
    });
  });

  it('takes the first match only, unless asked for all', async () => {
    const props = { html: '<p>1</p><p>2</p>', target: 'paragraphs' };
    expect(await extractFromHtml.execute({ auth: noAuth, props })).toEqual({ result: '1' });
    expect(
      await extractFromHtml.execute({ auth: noAuth, props: { ...props, returnMultiple: true } }),
    ).toEqual({
      result: ['1', '2'],
    });
  });

  it.each([
    [
      'replaces with what stands around the match',
      replace,
      { text: 'abc', find: 'b', replacement: "[$`$'$&$$]" },
      { result: 'a[acb$]c' },
    ],
    [
      'replaces in a long text',
      replace,
      { text: 'ab'.repeat(1_000_000), find: 'B', replacement: '', caseInsensitive: true },
      { result: 'a'.repeat(1_000_000) },
    ],
    [
      'finds the end of a long text',
      find,
      { text: `${'a'.repeat(2_000_000)}.`, pattern: '.' },
      { found: true, index: 2_000_000, match: '.' },
    ],
    [
      'makes a slug of a long text',
      slugify,
      { text: ` Hé, ${'É!'.repeat(50_000)}` },
      { slug: `he${'-e'.repeat(50_000)}` },
    ],
  ] as const)('%s in a process of its own', async (_label, action, props, expected) => {
    const spawn = jest.spyOn(childProcess, 'spawn');
    expect(await action.execute({ auth: noAuth, props: props })).toEqual(expected);
    expect(spawn).toHaveBeenCalledTimes(1);
    spawn.mockRestore();
  });

  it.each([
    ['a long separator', concat, { texts: new Array<string>(3_000).fill(''), separator: 's'.repeat(3_000) }],
    [
      'one wide cell',
      jsonToAsciiTable,
      { data: [{ a: 'x'.repeat(10_000) }, ...new Array<object>(1_000).fill({})] },
    ],
    [
      'a column of its own for each row',
      jsonToAsciiTable,
      { data: Array.from({ length: 20_000 }, (_, i) => ({ [i]: 1 })) },
    ],
  ] as const)('refuses a list that grows over what a step may return: %s', async (_label, action, props) => {
    const started = Date.now();
    await expect(action.execute({ auth: noAuth, props: props })).rejects.toMatchObject({
      code: 'invalid_input',
      retryable: false,
      message: 'This list gives more than 4 MB. Make it return less, or give it less data.',
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
