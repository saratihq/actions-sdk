import { defineAction } from '../../core/action';
import type { JsonValue } from '../../core/http/types';
import { isolated } from '../../core/isolated';
import { checkbox, json, longText, shortText } from '../../core/props';
import type * as Work from './xml.work';

const xml = isolated<typeof Work>(require.resolve('./xml.work'));

export const JSON_TO_XML_TYPE = 'xml.convert_json_to_xml';
export interface JsonToXmlResult {
  result: string;
}
export const convertJsonToXml = defineAction({
  type: JSON_TO_XML_TYPE,
  name: 'Convert JSON to XML',
  description: 'Serialise a JSON value into an XML document.',
  auth: { type: 'none' },
  props: {
    data: json({ label: 'JSON', required: true }),
    rootName: shortText({ label: 'Root element name', required: false, defaultValue: 'root' }),
  },
  run: async ({ props }): Promise<JsonToXmlResult> => ({
    result: await xml('xmlOf', 'JSON', { data: props.data, rootName: props.rootName }),
  }),
});

export const XML_TO_JSON_TYPE = 'xml.convert_xml_to_json';
export interface XmlToJsonResult {
  result: JsonValue;
}
export const convertXmlToJson = defineAction({
  type: XML_TO_JSON_TYPE,
  name: 'Convert XML to JSON',
  description: 'Parse an XML document into a JSON value.',
  auth: { type: 'none' },
  props: {
    xml: longText({ label: 'XML', description: 'The XML string to convert.', required: true }),
    ignoreAttributes: checkbox({
      label: 'Ignore Attributes',
      description: 'When off, attributes are included with an "@_" prefix (e.g. id="42" → {"@_id": "42"}).',
      required: false,
      defaultValue: false,
    }),
  },
  run: async ({ props }): Promise<XmlToJsonResult> => ({
    result: await xml('jsonOf', 'XML', {
      xml: props.xml,
      ignoreAttributes: props.ignoreAttributes ?? false,
    }),
  }),
});
