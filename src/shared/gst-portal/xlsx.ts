/** Spreadsheet writer. Text cells are stored as text (never evaluated), so no formula escaping is needed here. */
import ExcelJS from 'exceljs';
import type { GstTable } from '@/shared/invoicing/gstr1.js';

export async function writeWorkbook(tables: GstTable[]): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  for (const table of tables) {
    const sheet = book.addWorksheet(table.sheet.slice(0, 31));
    sheet.addRow([`${table.title} — prepared for review, not filed`]).font = { bold: true };
    sheet.addRow(table.header).font = { bold: true };
    for (const row of table.rows) sheet.addRow(row);
    sheet.columns.forEach((c) => {
      c.width = 18;
    });
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}
