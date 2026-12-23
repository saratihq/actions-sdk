import { createHash } from 'node:crypto';

import { defineTrigger } from '../../core/trigger';
import type { JsonValue } from '../../core/http/types';
import { shortText } from '../../core/props';
import { sheetsAuth, spreadsheetIdProp, valuesUrl } from './common';

/** Polling trigger (`sheets.new_row`) — fires for each row added after activation; a row's identity is a hash of its CONTENT, never its position (Sheets exposes no row id). */
export const SHEETS_NEW_ROW_TYPE = 'sheets.new_row';

/** Store key for the set of content hashes already accounted for (baseline + emitted). */
const SEEN_HASHES_KEY = 'seenRowHashes';

/** The content hashes every version up to 0.4.0 cuts the set to. */
const EARLIER_CAP = 5000;

/** A normalised new-row event — trimmed to the fields a workflow reads. */
export interface SheetRowEvent {
  /** 1-based row number in the worksheet at the time of this poll. */
  rowNumber: number;
  /** The row's cells, left to right (unformatted values). */
  cells: JsonValue[];
  /** The row keyed by the header row (row 1), when a header is present. */
  fields: Record<string, JsonValue>;
}

interface ValueRange {
  range?: string;
  majorDimension?: string;
  values?: JsonValue[][];
}

/** Position-independent identity for a row: a hash of its cell content. */
function rowHash(cells: JsonValue[]): string {
  return createHash('sha256').update(JSON.stringify(cells)).digest('hex').slice(0, 32);
}

/** Build the header→cell object for a row, using row 1 as the header labels. */
function toFields(header: JsonValue[], row: JsonValue[]): Record<string, JsonValue> {
  const fields: Record<string, JsonValue> = {};
  for (let col = 0; col < header.length; col += 1) {
    const key = header[col];
    if (typeof key === 'string' && key.length > 0) fields[key] = row[col] ?? '';
  }
  return fields;
}

export const newRow = defineTrigger({
  type: SHEETS_NEW_ROW_TYPE,
  strategy: 'polling',
  name: 'New row',
  description: 'Fires when a row is added to a Google Sheets worksheet.',
  auth: sheetsAuth,
  props: {
    spreadsheetId: spreadsheetIdProp(),
    range: shortText<true>({
      label: 'Worksheet',
      description: 'Tab name (e.g. Sheet1) or A1 range covering the data, including the header row.',
      required: true,
    }),
  },
  sampleData: {
    rowNumber: 2,
    cells: ['Ada Lovelace', 'ada@example.com', 'Analytical Engine'],
    fields: { Name: 'Ada Lovelace', Email: 'ada@example.com', Project: 'Analytical Engine' },
  },
  wholeList: true,
  startsSilent: true,
  memory: { name: SEEN_HASHES_KEY, room: EARLIER_CAP },
  async poll({ auth, props, http }): Promise<SheetRowEvent[]> {
    const res = await http.get<ValueRange>(valuesUrl(props.spreadsheetId, props.range), {
      auth,
      // Unformatted values keep the content hash stable across a viewer's locale.
      query: { valueRenderOption: 'UNFORMATTED_VALUE' },
    });
    const [header = [], ...rows] = res.data.values ?? [];
    // rowNumber is 1-based, and row 1 is the header.
    return rows.map((row, index) => ({ rowNumber: index + 2, cells: row, fields: toFields(header, row) }));
  },
  dedupeKey: (event): string => rowHash(event.cells),
});
