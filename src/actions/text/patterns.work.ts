export interface Search {
  text: string;
  find: string;
  /** `find` is a regular expression the person wrote, not plain text. */
  isPattern: boolean;
  ignoreCase: boolean;
}

export interface Found {
  found: boolean;
  index: number;
  match: string | null;
}

function patternOf({ find, isPattern, ignoreCase }: Search, flag = ''): RegExp {
  const source = isPattern ? find : find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return new RegExp(source, `${flag}${ignoreCase ? 'i' : ''}`);
  } catch (err) {
    throw new Error(`invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export const replaceAll = (search: Search & { replacement: string }): string =>
  search.text.replace(patternOf(search, 'g'), search.replacement);

export const splitAt = ({ text, find }: Search): string[] => text.split(find);

export function findFirst(search: Search): Found {
  const m = patternOf(search).exec(search.text);
  return m ? { found: true, index: m.index, match: m[0] } : { found: false, index: -1, match: null };
}

export const findEvery = (search: Search): string[] => [...(search.text.match(patternOf(search, 'g')) ?? [])];

export const slugOf = (text: string): string =>
  text
    .replace(/[\u0080-\u{10ffff}]/gu, (char) => char.normalize('NFKD')) // one character at a time, in one pass
    .replace(/[\u0300-\u036f]/g, '') // strip combining diacritics
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

export function textOf(html: string): string {
  const withoutTags = html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '');
  const decoded = withoutTags
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&[a-z]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? m);
  return decoded.replace(/[ \t]+/g, ' ').trim();
}
