import { defineAction } from '../../core/action';
import { ActionError } from '../../core/errors';
import type { JsonValue } from '../../core/http/types';
import { isolated } from '../../core/isolated';
import { assertFits } from '../../core/limits';
import { checkbox, dropdown, json, longText, number, shortText } from '../../core/props';
import type * as Html from './html.work';
import type * as Markdown from './markdown.work';
import * as here from './patterns.work';
import type * as Turndown from './turndown.work';

type MarkdownFlavor = 'github' | 'original' | 'vanilla';
type ExtractTarget = 'title' | 'links' | 'images' | 'headings' | 'paragraphs' | 'custom';

const patterns = isolated<typeof here>(require.resolve('./patterns.work'));
const html = isolated<typeof Html>(require.resolve('./html.work'));
const markdown = isolated<typeof Markdown>(require.resolve('./markdown.work'));
const turndown = isolated<typeof Turndown>(require.resolve('./turndown.work'));

/** Text times what is looked for and put in: up to here a plain search takes milliseconds and its result stays small. */
const SMALL_SEARCH = 2_000_000;

/** Characters: up to here a slug takes milliseconds. */
const SMALL_TEXT = 100_000;

/** Whether this search is small enough to run in the service itself; a pattern a person wrote can take any time. */
function isSmall({ text, find, isPattern }: here.Search, replacement = ''): boolean {
  // A "$" in the replacement can stand for the whole text around the match.
  if (isPattern || replacement.includes('$')) return false;
  return text.length * (1 + find.length + replacement.length) <= SMALL_SEARCH;
}

const nameOf = ({ isPattern }: here.Search): string => (isPattern ? 'pattern' : 'search');

export const SET_TEXT_TYPE = 'text.set_text';
export interface SetTextResult {
  result: string;
}
export const setText = defineAction({
  type: SET_TEXT_TYPE,
  name: 'Set Text',
  description: 'Hold a text you write yourself, for later steps to use.',
  auth: { type: 'none' },
  props: { text: longText({ label: 'Text', required: true }) },
  run: ({ props }): Promise<SetTextResult> => Promise.resolve({ result: props.text }),
});

export const CONCAT_TYPE = 'text.concat';
export const concat = defineAction({
  type: CONCAT_TYPE,
  name: 'Concatenate',
  description: 'Join a list of values into a single string with an optional separator.',
  auth: { type: 'none' },
  props: {
    texts: json({ label: 'Texts', description: 'A JSON array of values to join.', required: true }),
    separator: shortText({ label: 'Separator', required: false, defaultValue: '' }),
  },
  // Output contract: the bare joined string, never a `{ result }` wrapper.
  run: ({ props }): Promise<string> => {
    if (!Array.isArray(props.texts)) {
      throw new ActionError({
        code: 'invalid_input',
        message: '"texts" must be a JSON array',
        retryable: false,
      });
    }
    const parts = props.texts.map((v) =>
      v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v),
    );
    const separator = props.separator ?? '';
    const length = parts.reduce((total, part) => total + part.length, separator.length * (parts.length - 1));
    assertFits('list', length);
    return Promise.resolve(parts.join(separator));
  },
});

const searchOf = (
  text: string,
  find: string,
  { useRegex, caseInsensitive }: { useRegex?: boolean; caseInsensitive?: boolean } = {},
): here.Search => ({ text, find, isPattern: useRegex ?? false, ignoreCase: caseInsensitive ?? false });

export const REPLACE_TYPE = 'text.replace';
export interface ReplaceResult {
  result: string;
}
export const replace = defineAction({
  type: REPLACE_TYPE,
  name: 'Replace',
  description: 'Replace occurrences of a pattern in the text.',
  auth: { type: 'none' },
  props: {
    text: longText({ label: 'Text', required: true }),
    find: shortText({ label: 'Find', required: true }),
    replacement: shortText({ label: 'Replace with', required: false, defaultValue: '' }),
    useRegex: checkbox({ label: 'Use regular expression', required: false, defaultValue: false }),
    caseInsensitive: checkbox({ label: 'Case insensitive', required: false, defaultValue: false }),
  },
  run: async ({ props }): Promise<ReplaceResult> => {
    const search = { ...searchOf(props.text, props.find, props), replacement: props.replacement ?? '' };
    const small = isSmall(search, search.replacement);
    const result = small ? here.replaceAll(search) : await patterns('replaceAll', nameOf(search), search);
    return { result };
  },
});

export const SPLIT_TYPE = 'text.split';
export interface SplitResult {
  result: string[];
}
export const split = defineAction({
  type: SPLIT_TYPE,
  name: 'Split',
  description: 'Split the text into a list by a delimiter.',
  auth: { type: 'none' },
  props: {
    text: longText({ label: 'Text', required: true }),
    delimiter: shortText({ label: 'Delimiter', required: true, defaultValue: ',' }),
  },
  run: async ({ props }): Promise<SplitResult> => {
    const search = searchOf(props.text, props.delimiter);
    return { result: isSmall(search) ? here.splitAt(search) : await patterns('splitAt', 'search', search) };
  },
});

export const FIND_TYPE = 'text.find';
export type FindResult = here.Found;
export const find = defineAction({
  type: FIND_TYPE,
  name: 'Find',
  description: 'Find the first occurrence of a pattern in the text.',
  auth: { type: 'none' },
  props: {
    text: longText({ label: 'Text', required: true }),
    pattern: shortText({ label: 'Pattern', required: true }),
    useRegex: checkbox({ label: 'Use regular expression', required: false, defaultValue: false }),
    caseInsensitive: checkbox({ label: 'Case insensitive', required: false, defaultValue: false }),
  },
  run: async ({ props }): Promise<FindResult> => {
    const search = searchOf(props.text, props.pattern, props);
    return isSmall(search) ? here.findFirst(search) : patterns('findFirst', nameOf(search), search);
  },
});

export const FIND_ALL_TYPE = 'text.find_all';
export interface FindAllResult {
  matches: string[];
  count: number;
}
export const findAll = defineAction({
  type: FIND_ALL_TYPE,
  name: 'Find All',
  description: 'Find every occurrence of a pattern in the text.',
  auth: { type: 'none' },
  props: {
    text: longText({ label: 'Text', required: true }),
    pattern: shortText({ label: 'Pattern', required: true }),
    useRegex: checkbox({ label: 'Use regular expression', required: false, defaultValue: false }),
    caseInsensitive: checkbox({ label: 'Case insensitive', required: false, defaultValue: false }),
  },
  run: async ({ props }): Promise<FindAllResult> => {
    const search = searchOf(props.text, props.pattern, props);
    const matches = isSmall(search)
      ? here.findEvery(search)
      : await patterns('findEvery', nameOf(search), search);
    return { matches, count: matches.length };
  },
});

export const SLUGIFY_TYPE = 'text.slugify';
export interface SlugifyResult {
  slug: string;
}
export const slugify = defineAction({
  type: SLUGIFY_TYPE,
  name: 'Slugify',
  description: 'Convert the text to a URL-friendly slug.',
  auth: { type: 'none' },
  props: { text: shortText({ label: 'Text', required: true }) },
  run: async ({ props }): Promise<SlugifyResult> => ({
    slug:
      props.text.length <= SMALL_TEXT
        ? here.slugOf(props.text)
        : await patterns('slugOf', 'text', props.text),
  }),
});

export const DEFAULT_VALUE_TYPE = 'text.default_value';
export interface DefaultValueResult {
  result: string;
}
export const defaultValue = defineAction({
  type: DEFAULT_VALUE_TYPE,
  name: 'Use Default Value if Input is Empty',
  description: 'Return the text, or a default when the text is empty.',
  auth: { type: 'none' },
  props: {
    text: shortText({ label: 'Text', required: false }),
    default: shortText({ label: 'Default value', required: true }),
  },
  run: ({ props }): Promise<DefaultValueResult> => {
    const value = props.text ?? '';
    return Promise.resolve({ result: value.trim().length > 0 ? value : props.default });
  },
});

export const STRIP_HTML_TYPE = 'text.strip_html';
export interface StripHtmlResult {
  text: string;
}
export const stripHtml = defineAction({
  type: STRIP_HTML_TYPE,
  name: 'Remove HTML Tags',
  description: 'Strip HTML tags from the text, leaving the plain text.',
  auth: { type: 'none' },
  props: { html: longText({ label: 'HTML', required: true }) },
  run: async ({ props }): Promise<StripHtmlResult> => ({
    text: await patterns('textOf', 'HTML', props.html),
  }),
});

export const JSON_TO_TABLE_TYPE = 'text.json_to_ascii_table';
export interface JsonToTableResult {
  table: string;
}
function cell(value: JsonValue | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
export const jsonToAsciiTable = defineAction({
  type: JSON_TO_TABLE_TYPE,
  name: 'List to Text Table',
  description: 'Render a JSON array of objects as a monospaced ASCII table.',
  auth: { type: 'none' },
  props: { data: json({ label: 'Rows', description: 'A JSON array of objects.', required: true }) },
  run: ({ props }): Promise<JsonToTableResult> => {
    if (!Array.isArray(props.data)) {
      throw new ActionError({
        code: 'invalid_input',
        message: '"data" must be a JSON array',
        retryable: false,
      });
    }
    const rows = props.data.filter(
      (r): r is { [k: string]: JsonValue } => typeof r === 'object' && r !== null && !Array.isArray(r),
    );
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    if (columns.length === 0) return Promise.resolve({ table: '' });
    // Each row takes at least a separator a column, before any cell is written out.
    assertFits('list', rows.length * columns.length * 3);
    const cells = rows.map((row) => columns.map((col) => cell(row[col])));
    const widths = columns.map((col, i) =>
      cells.reduce((widest, row) => Math.max(widest, row[i]?.length ?? 0), col.length),
    );
    const lineLength = widths.reduce((total, width) => total + width + 3, 1);
    assertFits('list', (rows.length + 4) * lineLength);
    const line = (values: string[]): string =>
      `| ${values.map((c, i) => c.padEnd(widths[i] ?? 0)).join(' | ')} |`;
    const divider = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`;
    return Promise.resolve({
      table: [divider, line(columns), divider, ...cells.map(line), divider].join('\n'),
    });
  },
});

export const MARKDOWN_TO_HTML_TYPE = 'text.markdown_to_html';
export interface MarkdownToHtmlResult {
  html: string;
}
export const markdownToHtml = defineAction({
  type: MARKDOWN_TO_HTML_TYPE,
  name: 'Markdown to HTML',
  description: 'Convert Markdown to HTML.',
  auth: { type: 'none' },
  props: {
    markdown: longText({ label: 'Markdown Content', required: true }),
    flavor: dropdown<MarkdownFlavor, false>({
      label: 'Flavor of Markdown',
      required: false,
      defaultValue: 'github',
      options: [
        { label: 'Default', value: 'vanilla' },
        { label: 'Original', value: 'original' },
        { label: 'GitHub', value: 'github' },
      ],
    }),
    headerLevelStart: number({ label: 'Minimum Header Level', required: false, defaultValue: 1 }),
    tables: checkbox({ label: 'Support Tables', required: false, defaultValue: true }),
    noHeaderId: checkbox({ label: 'No Header ID', required: false, defaultValue: false }),
    simpleLineBreaks: checkbox({ label: 'Simple Line Breaks', required: false, defaultValue: false }),
    openLinksInNewWindow: checkbox({
      label: 'Open Links in New Window',
      required: false,
      defaultValue: false,
    }),
  },
  run: async ({ props }): Promise<MarkdownToHtmlResult> => {
    const headerLevelStart = props.headerLevelStart ?? 1;
    if (headerLevelStart < 1 || headerLevelStart > 6) {
      throw new ActionError({
        code: 'invalid_input',
        message: 'Minimum Header Level must be between 1 and 6.',
        retryable: false,
      });
    }
    const options = {
      headerLevelStart,
      omitExtraWLInCodeBlocks: true,
      noHeaderId: props.noHeaderId ?? false,
      tables: props.tables ?? true,
      simpleLineBreaks: props.simpleLineBreaks ?? false,
      openLinksInNewWindow: props.openLinksInNewWindow ?? false,
    };
    const flavor = props.flavor ?? 'github';
    return { html: await markdown('htmlOf', 'Markdown', { markdown: props.markdown, flavor, options }) };
  },
});

export const HTML_TO_MARKDOWN_TYPE = 'text.html_to_markdown';
export interface HtmlToMarkdownResult {
  markdown: string;
}
export const htmlToMarkdown = defineAction({
  type: HTML_TO_MARKDOWN_TYPE,
  name: 'HTML to Markdown',
  description: 'Convert HTML to Markdown.',
  auth: { type: 'none' },
  props: { html: longText({ label: 'HTML Content', required: true }) },
  run: async ({ props }): Promise<HtmlToMarkdownResult> => ({
    markdown: await turndown('markdownOf', 'HTML', props.html),
  }),
});

const PREDEFINED_SELECTORS: Record<Exclude<ExtractTarget, 'custom'>, string> = {
  title: 'title',
  links: 'a[href]',
  images: 'img[src]',
  headings: 'h1, h2, h3',
  paragraphs: 'p',
};

export const EXTRACT_FROM_HTML_TYPE = 'text.extract_from_html';
export interface ExtractFromHtmlResult {
  result: string | string[] | null;
}
export const extractFromHtml = defineAction({
  type: EXTRACT_FROM_HTML_TYPE,
  name: 'Extract from HTML',
  description: 'Extract elements or data from an HTML document with a CSS selector.',
  auth: { type: 'none' },
  props: {
    html: longText({ label: 'HTML Content', required: true }),
    target: dropdown<ExtractTarget, false>({
      label: 'Extraction Target',
      required: false,
      defaultValue: 'title',
      options: [
        { label: 'Page Title', value: 'title' },
        { label: 'All Links (<a> elements)', value: 'links' },
        { label: 'All Images', value: 'images' },
        { label: 'Main Headings (H1, H2, H3)', value: 'headings' },
        { label: 'Paragraphs / Text Blocks', value: 'paragraphs' },
        { label: 'Custom CSS Selector (Advanced)', value: 'custom' },
      ],
    }),
    selector: shortText({ label: 'Custom CSS Selector', required: false }),
    extractionType: dropdown<Html.ExtractionType, false>({
      label: 'Extraction Type',
      required: false,
      defaultValue: 'textContent',
      options: [
        { label: 'Text Content (Clean Text)', value: 'textContent' },
        { label: 'Inner HTML', value: 'innerHtml' },
        { label: 'Outer HTML', value: 'outerHtml' },
        { label: 'Attribute (e.g., href, src)', value: 'attribute' },
      ],
    }),
    attributeName: shortText({ label: 'Attribute Name', required: false }),
    returnMultiple: checkbox({ label: 'Return Multiple Elements', required: false, defaultValue: false }),
  },
  run: async ({ props }): Promise<ExtractFromHtmlResult> => {
    const target = props.target ?? 'title';
    const extractionType = props.extractionType ?? 'textContent';
    const finalSelector = target === 'custom' ? props.selector : PREDEFINED_SELECTORS[target];
    if (target === 'custom' && (!finalSelector || finalSelector.length === 0)) {
      throw new ActionError({
        code: 'invalid_input',
        message: 'A Custom CSS Selector is required when the target is "Custom".',
        retryable: false,
      });
    }
    if (extractionType === 'attribute' && (!props.attributeName || props.attributeName.length === 0)) {
      throw new ActionError({
        code: 'invalid_input',
        message: 'An Attribute Name is required when the extraction type is "Attribute".',
        retryable: false,
      });
    }
    const found = await html('extractAll', 'HTML', {
      html: props.html,
      selector: finalSelector ?? '',
      type: extractionType,
      attribute: props.attributeName ?? '',
      onlyFirst: !props.returnMultiple,
    });
    return { result: props.returnMultiple ? found : (found[0] ?? null) };
  },
});
