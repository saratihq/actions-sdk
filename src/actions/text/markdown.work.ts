import { Converter, type ConverterOptions, type Flavor } from 'showdown';

export interface MarkdownInput {
  markdown: string;
  flavor: Flavor;
  options: ConverterOptions;
}

export function htmlOf({ markdown, flavor, options }: MarkdownInput): string {
  const converter = new Converter(options);
  converter.setFlavor(flavor);
  return converter.makeHtml(markdown);
}
