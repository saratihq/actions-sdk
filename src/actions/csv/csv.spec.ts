import { Workbook } from 'exceljs';

import { FakeTransport, stubAuth } from '../../testing/fakes';
import { convertCsvToJson, convertExcelToCsv, convertJsonToCsv, csvActions } from './index';

const noAuth = stubAuth(new FakeTransport(() => ({ status: 200, headers: {}, data: {} })));

/** Build a small .xlsx workbook in memory so the Excel test needs no fixture file. */
async function makeWorkbook(): Promise<Buffer> {
  const wb = new Workbook();
  const first = wb.addWorksheet('People');
  first.addRow(['name', 'age']);
  first.addRow(['Ann', 30]);
  first.addRow(['Bob', 5]);
  const second = wb.addWorksheet('Notes');
  second.addRow(['note']);
  second.addRow(['has, comma']);
  const buffer = await wb.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

describe('csv actions', () => {
  it('parses CSV with a header into objects', async () => {
    const out = await convertCsvToJson.execute({
      auth: noAuth,
      props: { csv: 'name,age\nAnn,30\nBob,5' },
    });
    expect(out.result).toEqual([
      { name: 'Ann', age: '30' },
      { name: 'Bob', age: '5' },
    ]);
  });

  it('honours quoted fields with embedded commas, quotes and newlines', async () => {
    const csv = 'a,b\n"hello, world","she said ""hi"""\n"line1\nline2",plain';
    const out = await convertCsvToJson.execute({ auth: noAuth, props: { csv } });
    expect(out.result).toEqual([
      { a: 'hello, world', b: 'she said "hi"' },
      { a: 'line1\nline2', b: 'plain' },
    ]);
  });

  it('returns a matrix when there is no header', async () => {
    const out = await convertCsvToJson.execute({
      auth: noAuth,
      props: { csv: '1;2;3\n4;5;6', delimiter: ';', hasHeader: false },
    });
    expect(out.result).toEqual([
      ['1', '2', '3'],
      ['4', '5', '6'],
    ]);
  });

  it.each([
    ['a quote inside a cell', 'a"b,c"d,e', [['ab,cd', 'e']]],
    ['text after a closing quote', '"a"b,"c" ', [['ab', 'c ']]],
    ['doubled quotes', '"""",""""""', [['"', '""']]],
    ['a quote left open', '"a,b\nc', [['a,b\nc']]],
    ['carriage returns outside quotes only', 'a\r\n"b\r\n"\r\n', [['a'], ['b\r\n']]],
    [
      'a short cell after a long one',
      'long cell,b\n,c',
      [
        ['long cell', 'b'],
        ['', 'c'],
      ],
    ],
    [
      'accents and emoji',
      'é,ÿ,€\n👍🏽,"ab👍"',
      [
        ['é', 'ÿ', '€'],
        ['👍🏽', 'ab👍'],
      ],
    ],
  ])('reads %s', async (_label, csv, result) => {
    expect(await convertCsvToJson.execute({ auth: noAuth, props: { csv, hasHeader: false } })).toEqual({
      result,
    });
  });

  it('reads one cell of many characters without a copy for each', async () => {
    const cell = 'word '.repeat(700_000);
    const before = process.memoryUsage().heapUsed;
    const out = await convertCsvToJson.execute({ auth: noAuth, props: { csv: `note\n"${cell}"` } });
    expect((process.memoryUsage().heapUsed - before) / cell.length).toBeLessThan(8);
    expect(out.result).toEqual([{ note: cell }]);
  });

  it('serialises objects to CSV, quoting where needed', async () => {
    const out = await convertJsonToCsv.execute({
      auth: noAuth,
      props: {
        data: [
          { name: 'Ann', note: 'a, b' },
          { name: 'Bob', note: 'plain' },
        ],
      },
    });
    expect(out.result).toBe('name,note\nAnn,"a, b"\nBob,plain');
  });

  it('round-trips CSV → JSON → CSV', async () => {
    const csv = 'name,note\nAnn,"a, b"\nBob,plain';
    const parsed = await convertCsvToJson.execute({ auth: noAuth, props: { csv } });
    const back = await convertJsonToCsv.execute({ auth: noAuth, props: { data: parsed.result } });
    expect(back.result).toBe(csv);
  });

  it('rejects a non-array json input', async () => {
    await expect(convertJsonToCsv.execute({ auth: noAuth, props: { data: { a: 1 } } })).rejects.toMatchObject(
      { code: 'invalid_input' },
    );
  });

  it('converts the first Excel sheet to CSV and lists available sheets', async () => {
    const data = await makeWorkbook();
    const out = await convertExcelToCsv.execute({
      auth: noAuth,
      props: { file: { filename: 'people.xlsx', data } },
    });
    expect(out.csv).toBe('name,age\nAnn,30\nBob,5');
    expect(out.sheet_name).toBe('People');
    expect(out.available_sheets).toEqual(['People', 'Notes']);
  });

  it('applies a non-comma delimiter', async () => {
    const data = await makeWorkbook();
    const out = await convertExcelToCsv.execute({
      auth: noAuth,
      props: { file: { filename: 'people.xlsx', data }, delimiter: ';' },
    });
    expect(out.csv).toBe('name;age\nAnn;30\nBob;5');
  });

  it('selects a named sheet and quotes cells containing the delimiter', async () => {
    const data = await makeWorkbook();
    const out = await convertExcelToCsv.execute({
      auth: noAuth,
      props: { file: { filename: 'people.xlsx', data }, sheetName: 'Notes' },
    });
    expect(out.csv).toBe('note\n"has, comma"');
    expect(out.sheet_name).toBe('Notes');
  });

  it('rejects a non-xlsx payload', async () => {
    await expect(
      convertExcelToCsv.execute({
        auth: noAuth,
        props: { file: { filename: 'not.xlsx', data: Buffer.from('just text, not a zip') } },
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('rejects an unknown sheet name', async () => {
    const data = await makeWorkbook();
    await expect(
      convertExcelToCsv.execute({
        auth: noAuth,
        props: { file: { filename: 'people.xlsx', data }, sheetName: 'Missing' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('exposes three actions, all csv.* typed', () => {
    expect(csvActions).toHaveLength(3);
    for (const action of csvActions) expect(action.type.startsWith('csv.')).toBe(true);
  });

  it.each([
    [
      'many rows with many columns',
      convertCsvToJson,
      { csv: `${'column,'.repeat(1_000)}\n${'1\n'.repeat(1_000)}` },
      'CSV',
    ],
    ['many empty cells', convertCsvToJson, { csv: ','.repeat(1_500_000), hasHeader: false }, 'CSV'],
    [
      'a column of its own for each row',
      convertJsonToCsv,
      { data: Array.from({ length: 5_000 }, (_, i) => ({ [i]: 1 })) },
      'list',
    ],
  ] as const)('refuses what grows over what a step may return: %s', async (_label, action, props, what) => {
    await expect(action.execute({ auth: noAuth, props: props })).rejects.toMatchObject({
      code: 'invalid_input',
      message: `This ${what} gives more than 4 MB. Make it return less, or give it less data.`,
    });
  });

  it('refuses a workbook with one cell far from the rest', async () => {
    const workbook = new Workbook();
    workbook.addWorksheet('Far').getCell('ZZ20000').value = 1;
    const data = Buffer.from(await workbook.xlsx.writeBuffer());
    await expect(
      convertExcelToCsv.execute({ auth: noAuth, props: { file: { filename: 'far.xlsx', data } } }),
    ).rejects.toMatchObject({
      message: 'This workbook gives more than 4 MB. Make it return less, or give it less data.',
    });
  });
});
