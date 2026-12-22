import { parse } from 'node-html-parser';

export type ExtractionType = 'textContent' | 'innerHtml' | 'outerHtml' | 'attribute';

export interface Extraction {
  html: string;
  selector: string;
  type: ExtractionType;
  attribute: string;
  onlyFirst: boolean;
}

export function extractAll({ html, selector, type, attribute, onlyFirst }: Extraction): string[] {
  try {
    return parse(html)
      .querySelectorAll(selector)
      .slice(0, onlyFirst ? 1 : undefined)
      .map((el) => {
        switch (type) {
          case 'innerHtml':
            return el.innerHTML;
          case 'outerHtml':
            return el.outerHTML;
          case 'attribute':
            return el.getAttribute(attribute) ?? '';
          case 'textContent':
          default:
            return (el.textContent ?? '').trim();
        }
      });
  } catch (err) {
    throw new Error(
      `Invalid CSS selector "${selector}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
