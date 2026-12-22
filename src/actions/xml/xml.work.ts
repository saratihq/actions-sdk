import { XMLParser, XMLValidator } from 'fast-xml-parser';

import type { JsonValue } from '../../core/http/types';

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Coerce a JSON key into a valid XML element name. */
function tagName(key: string): string {
  const cleaned = key.replace(/[^a-zA-Z0-9_.-]/g, '_');
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

/** Serialise one value under `key`; arrays repeat the tag, objects nest, scalars become text. */
function serialize(value: JsonValue, key: string, indent: string): string {
  if (Array.isArray(value)) {
    return value.map((item) => serialize(item, key, indent)).join('\n');
  }
  const name = tagName(key);
  if (value === null) return `${indent}<${name}/>`;
  if (typeof value === 'object') {
    const children = Object.entries(value)
      .map(([k, v]) => serialize(v, k, `${indent}  `))
      .join('\n');
    return children.length > 0
      ? `${indent}<${name}>\n${children}\n${indent}</${name}>`
      : `${indent}<${name}/>`;
  }
  return `${indent}<${name}>${escapeXml(String(value))}</${name}>`;
}

export function xmlOf({ data, rootName }: { data: JsonValue; rootName: string | undefined }): string {
  const root = tagName(rootName && rootName.length > 0 ? rootName : 'root');
  let body: string;
  if (Array.isArray(data)) {
    body = data.map((item) => serialize(item, 'item', '  ')).join('\n');
  } else if (typeof data === 'object' && data !== null) {
    body = Object.entries(data)
      .map(([k, v]) => serialize(v, k, '  '))
      .join('\n');
  } else {
    body = `  ${escapeXml(String(data ?? ''))}`;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root}>\n${body}\n</${root}>`;
}

export function jsonOf({ xml, ignoreAttributes }: { xml: string; ignoreAttributes: boolean }): JsonValue {
  const validation = XMLValidator.validate(xml);
  if (validation !== true) throw new Error(`Invalid XML: ${validation.err.msg}`);
  const parser = new XMLParser({ ignoreAttributes, ignoreDeclaration: true });
  return parser.parse(xml) as JsonValue;
}
