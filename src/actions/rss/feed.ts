/** A dependency-free RSS/Atom item extractor — targets `<item>`/`<entry>` blocks only, not general XML. */

export interface FeedItem {
  title: string;
  link: string;
  id: string;
  pubDate: string | null;
  summary: string;
  /** Who posted it: Atom `<author><name>`, else `<dc:creator>`, else RSS `<author>`; null when absent. */
  author: string | null;
}

const NAMED_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
};

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (m) => NAMED_ENTITIES[m] ?? m);
}

/** Unwrap a CDATA section (if present), decode entities, and trim. */
function clean(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  const inner = cdata ? (cdata[1] ?? '') : raw;
  return decodeEntities(inner).trim();
}

/** What the first element that `open` finds holds, up to the next `</tag>`; null when either end is missing. */
function contentOf(block: string, open: RegExp, tag: string): string | null {
  const opened = open.exec(block);
  if (!opened) return null;
  const start = block.indexOf('>', opened.index + opened[0].length);
  if (start < 0) return null;
  const close = new RegExp(`</${tag}>`, 'gi');
  close.lastIndex = start + 1;
  const closed = close.exec(block);
  return closed ? block.slice(start + 1, closed.index) : null;
}

/** The text content of the first `<tag>…</tag>` in a block, or null. */
function firstTag(block: string, tag: string): string | null {
  const content = contentOf(block, new RegExp(`<${tag}(?=[\\s>])`, 'i'), tag);
  return content === null ? null : clean(content);
}

/**
 * Resolve an item's author. Atom nests it (`<author><name>…`), RSS 2.0 uses `<dc:creator>` or an
 * `<author>` that is an email address — take the first that carries text.
 */
function extractAuthor(block: string): string | null {
  const atom = contentOf(block, /<author\b/i, 'author');
  if (atom !== null) {
    const inner = firstTag(atom, 'name') ?? clean(atom);
    if (inner) return inner;
  }
  return firstTag(block, 'dc:creator') ?? firstTag(block, 'creator');
}

/** The `href="…"` of the first `<link>` that has one, or null. */
function linkHref(block: string): string | null {
  const open = /<link\b/gi;
  const lastEnd = block.lastIndexOf('>');
  while (open.exec(block)) {
    const start = open.lastIndex;
    const end = block.indexOf('>', start);
    if (end < 0) return null;
    for (const { index } of [...block.slice(start, end).matchAll(/\bhref="/gi)].reverse()) {
      const from = start + index + 'href="'.length;
      const quote = block.indexOf('"', from);
      if (quote >= 0 && quote < lastEnd) return block.slice(from, quote);
    }
    open.lastIndex = end;
  }
  return null;
}

/** Resolve an item's link: an Atom `<link href="…"/>` first, else an RSS `<link>…</link>`. */
function extractLink(block: string): string {
  const href = linkHref(block);
  return href === null ? (firstTag(block, 'link') ?? '') : decodeEntities(href).trim();
}

/** Every `<item>…</item>` and `<entry>…</entry>`, in source order. */
function* itemBlocks(xml: string): Generator<string> {
  const open = /<(item|entry)\b/gi;
  const closers = new Map([
    ['item', /<\/item>/gi],
    ['entry', /<\/entry>/gi],
  ]);
  for (let opened = open.exec(xml); opened; opened = open.exec(xml)) {
    const name = (opened[1] ?? '').toLowerCase();
    const close = closers.get(name);
    if (!close) continue;
    close.lastIndex = open.lastIndex;
    if (close.exec(xml)) {
      open.lastIndex = close.lastIndex;
      yield xml.slice(opened.index, close.lastIndex);
    } else {
      closers.delete(name); // No later one is closed either.
    }
  }
}

/** Parse an RSS/Atom feed into normalised items, in source order. */
export function parseFeed(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const block of itemBlocks(xml)) {
    const link = extractLink(block);
    const id = firstTag(block, 'guid') ?? firstTag(block, 'id') ?? link;
    items.push({
      title: firstTag(block, 'title') ?? '',
      link,
      id,
      pubDate: firstTag(block, 'pubDate') ?? firstTag(block, 'published') ?? firstTag(block, 'updated'),
      summary: firstTag(block, 'description') ?? firstTag(block, 'summary') ?? '',
      author: extractAuthor(block),
    });
  }
  return items;
}
