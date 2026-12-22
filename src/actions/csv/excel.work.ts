import { Workbook } from 'exceljs';

import { assertFits } from '../../core/limits';
import { encodeCell } from './cell';

export interface SheetCsv {
  csv: string;
  sheet_name: string;
  available_sheets: string[];
}

export async function csvOf({
  bytes,
  sheetName,
  delimiter,
}: {
  bytes: Uint8Array;
  sheetName: string;
  delimiter: string;
}): Promise<SheetCsv> {
  const workbook = new Workbook();
  try {
    // exceljs augments the global Buffer type; cast to its exact param type to bridge it.
    await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  } catch (err) {
    throw new Error(`Failed to read the workbook: ${err instanceof Error ? err.message : String(err)}`);
  }
  const availableSheets = workbook.worksheets.map((ws) => ws.name);
  const worksheet = sheetName ? workbook.getWorksheet(sheetName) : workbook.worksheets[0];
  if (!worksheet) {
    throw new Error(
      sheetName
        ? `Sheet "${sheetName}" not found. Available sheets: ${availableSheets.join(', ')}`
        : 'The workbook contains no sheets.',
    );
  }
  const { columnCount, rowCount } = worksheet;
  // One stray cell far from the rest makes a sheet of a billion empty ones.
  assertFits('workbook', rowCount * columnCount);
  const lines: string[] = [];
  worksheet.eachRow({ includeEmpty: true }, (row) => {
    const cells: string[] = [];
    for (let c = 1; c <= columnCount; c++) cells.push(encodeCell(row.getCell(c).text ?? '', delimiter));
    lines.push(cells.join(delimiter));
  });
  return { csv: lines.join('\n'), sheet_name: worksheet.name, available_sheets: availableSheets };
}
