import childProcess, { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { FakeTransport, stubAuth } from '../testing/fakes';
import { rsaSignature } from './crypto';
import { convertExcelToCsv } from './csv';
import { runJsonataQuery } from './json';
import * as pdf from './pdf';
import { textToQrcode } from './qrcode';
import * as text from './text';
import { convertJsonToXml, convertXmlToJson } from './xml';

/**
 * A library working on a person's data can take any time and any memory, and so can a pattern a person wrote.
 * Both belong in a `*.work.ts` module, which only a process of its own loads (`core/isolated`).
 */
const src = join(__dirname, '..');
const sources = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .filter((path) => path.endsWith('.ts') && !path.endsWith('.spec.ts') && !path.startsWith('testing/'))
  .map((path) => ({ path, text: readFileSync(join(src, path), 'utf8') }));
const isWork = ({ path }: { path: string }): boolean => path.endsWith('.work.ts');

/** What a source loads: every import but the type-only ones. */
function loaded(text: string): string[] {
  const statics = [...text.matchAll(/^(?:import|export)\s(?!type\b)(?:[^;']*?\sfrom\s+)?'([^']+)'/gm)];
  const calls = [...text.matchAll(/\b(?:require|import|importEsm)\(\s*['"`]([^'"`]+)/g)];
  return [...statics, ...calls].map((match) => match[1] ?? '');
}
const isLibrary = (name: string): boolean => !name.startsWith('.') && !name.startsWith('node:');

describe('work modules', () => {
  it('are the only sources that load a library, but for the HTTP client', () => {
    const libraries = sources
      .filter((source) => !isWork(source))
      .flatMap(({ path, text }) =>
        loaded(text)
          .filter(isLibrary)
          .map((name) => `${path}: ${name}`),
      );
    expect(libraries.sort()).toEqual(['core/http/egress.ts: undici', 'core/http/guarded-fetch.ts: undici']);
  });

  it('are loaded by no other source when they load a library', () => {
    const own = sources.filter(isWork).filter(({ text }) => !loaded(text).some(isLibrary));
    expect(own.map(({ path }) => path).sort()).toEqual([
      'actions/crypto/rsa.work.ts',
      'actions/text/patterns.work.ts',
    ]);
    const loads = sources
      .filter((source) => !isWork(source))
      .flatMap(({ path, text }) =>
        loaded(text)
          .filter((name) => name.endsWith('.work'))
          .map((name) => relative(src, join(src, path, '..', `${name}.ts`))),
      );
    expect(loads).toEqual(['actions/text/patterns.work.ts']);
  });

  it('are the only actions that build a pattern, but for the feed reader and its own tags', () => {
    const building = sources
      .filter((source) => source.path.startsWith('actions/') && !isWork(source))
      .filter(({ text }) => /\bRegExp\s*\(/.test(text));
    expect(building.map(({ path }) => path)).toEqual(['actions/rss/feed.ts']);
  });

  // `url.searchParams` and `normalize()` on a whole text take more than one pass over a person's data.
  it('leave reading an address to readQuery, and normalize one character at a time', () => {
    const using = (use: RegExp): string[] =>
      sources
        .flatMap(({ path, text }) => [...text.matchAll(use)].map(([found]) => `${path}: ${found}`))
        .sort();
    expect(using(/\.searchParams\b/g)).toEqual([]);
    expect(using(/new URLSearchParams\([^)]*\)/g)).toEqual([
      'core/http/guarded-fetch.ts: new URLSearchParams(kept)',
      "core/http/query.ts: new URLSearchParams(`?${pairs.join('&')",
      'core/http/transport-direct.ts: new URLSearchParams({ v: secret })',
      'core/http/types.ts: new URLSearchParams()',
    ]);
    expect(using(/\S*\.normalize\(/g)).toEqual(['actions/text/patterns.work.ts: char.normalize(']);
  });

  it('leave the package without a library when it loads', () => {
    const script = `
      require(${JSON.stringify(join(src, '../dist/index.js'))});
      const packages = Object.keys(require.cache).map((path) => path.split('/node_modules/').pop());
      console.log([...new Set(packages.filter((path) => !path.startsWith('/')).map((path) => path.split('/')[0]))].join());
    `;
    const packages = execFileSync(process.execPath, ['-e', script], { env: {}, encoding: 'utf8' });
    expect(packages.trim()).toBe('undici');
  });
});

describe('steps that use a library, or a pattern a person wrote', () => {
  const auth = stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data: {} })));
  const file = { filename: 'a.pdf', data: Buffer.from('PK, and nothing of it readable') };
  const pattern = { text: 'a', pattern: 'a', useRegex: true };

  it.each([
    ['replace', text.replace, { text: 'a', find: 'a', replacement: 'b', useRegex: true }],
    ['find', text.find, pattern],
    ['findAll', text.findAll, pattern],
    ['stripHtml', text.stripHtml, { html: '<p>a</p>' }],
    ['extractFromHtml', text.extractFromHtml, { html: '<title>a</title>' }],
    ['markdownToHtml', text.markdownToHtml, { markdown: '# a' }],
    ['htmlToMarkdown', text.htmlToMarkdown, { html: '<p>a</p>' }],
    ['runJsonataQuery', runJsonataQuery, { data: {}, query: '$' }],
    ['convertXmlToJson', convertXmlToJson, { xml: '<a/>' }],
    ['convertJsonToXml', convertJsonToXml, { data: {} }],
    ['rsaSignature', rsaSignature, { text: 'a', privateKey: 'none', algorithm: 'sha256' }],
    ['textToQrcode', textToQrcode, { text: 'a' }],
    ['convertExcelToCsv', convertExcelToCsv, { file }],
    ['extractText', pdf.extractText, { file }],
    ['pdfPageCount', pdf.pdfPageCount, { file }],
    ['textToPdf', pdf.textToPdf, { text: 'a' }],
    ['imageToPdf', pdf.imageToPdf, { image: file }],
    ['mergePdfs', pdf.mergePdfs, { files: [file, file] }],
    ['extractPdfPages', pdf.extractPdfPages, { file, pageRanges: [{ startPage: 1, endPage: 1 }] }],
    ['addTextToPdf', pdf.addTextToPdf, { file, textItems: [{ text: 'a' }] }],
    ['addImageToPdf', pdf.addImageToPdf, { file, imageItems: [{ image: file }] }],
  ] as const)('%s runs in a process of its own', async (_name, action, props) => {
    const spawn = jest.spyOn(childProcess, 'spawn').mockImplementation(() => {
      throw Object.assign(new Error('refused'), { code: 'EAGAIN' });
    });
    try {
      // With no process to run in it has no answer, so nothing of it runs here.
      await expect(action.execute({ auth, props: props })).rejects.toMatchObject({
        message: 'This step runs in a process of its own, and this server could not start one (EAGAIN).',
      });
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      spawn.mockRestore();
    }
  });
});
