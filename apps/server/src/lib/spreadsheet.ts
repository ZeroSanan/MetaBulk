import ExcelJS from 'exceljs';
import { parse as parseCsv } from 'csv-parse/sync';
import { HttpError } from './http.js';

export const normHeader = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');

export type SheetKind = 'csv' | 'xlsx' | 'xls' | 'unknown';

/** Identify the upload by its first bytes, falling back to the file extension. */
export function detectKind(buf: Buffer, filename = ''): SheetKind {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'xlsx';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return 'xls';
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  const head = buf.subarray(0, 4096);
  // Text files (CSV/TSV) don't contain NUL bytes; UTF-16 exports do, which we don't support.
  if (head.includes(0)) return 'unknown';
  if (['xlsx', 'xls', 'numbers', 'ods', 'pdf', 'docx'].includes(ext)) return 'unknown';
  return 'csv';
}

/** Plain text for an ExcelJS cell value (rich text, formulas, hyperlinks, dates, numbers). */
function cellText(v: ExcelJS.CellValue): string {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? BigInt(v).toString() : String(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    if ('result' in v) return cellText((v as ExcelJS.CellFormulaValue).result as ExcelJS.CellValue);
    if ('text' in v) return cellText((v as ExcelJS.CellHyperlinkValue).text);
    if ('error' in v) return '';
  }
  return String(v);
}

async function readXlsx(buf: Buffer): Promise<Record<string, string>[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch (err) {
    throw new HttpError(400, `Could not read Excel file: ${(err as Error).message}`);
  }
  // First worksheet that has any data.
  const ws = wb.worksheets.find((w) => w.actualRowCount > 0);
  if (!ws) return [];
  let headers: string[] | null = null;
  const rows: Record<string, string>[] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const values = (row.values as ExcelJS.CellValue[]).slice(1).map((v) => cellText(v).trim());
    if (!headers) {
      const seen = new Map<string, number>();
      headers = values.map((h, i) => {
        let name = normHeader(h) || `column_${i + 1}`;
        const n = seen.get(name) ?? 0;
        seen.set(name, n + 1);
        if (n) name = `${name}_${n + 1}`;
        return name;
      });
      return;
    }
    if (values.every((v) => !v)) return;
    const rec: Record<string, string> = {};
    headers.forEach((h, i) => (rec[h] = values[i] ?? ''));
    rows.push(rec);
  });
  return rows;
}

/** Parse an uploaded contacts file (CSV or .xlsx) into rows keyed by normalized header. */
export async function readContactRows(buf: Buffer, filename = ''): Promise<Record<string, string>[]> {
  const kind = detectKind(buf, filename);
  if (kind === 'xlsx') return readXlsx(buf);
  if (kind === 'xls') throw new HttpError(400, 'Old Excel 97–2003 (.xls) files are not supported. In Excel, use File → Save As → Excel Workbook (.xlsx) or CSV, then import again.');
  if (kind === 'unknown') throw new HttpError(400, 'Unsupported file type. Upload a CSV (.csv) or Excel (.xlsx) file.');
  // Excel in many locales saves "CSV" with ';' (or tabs); pick the delimiter from the header line.
  const firstLine = buf.subarray(0, 4096).toString('utf8').split(/\r?\n/)[0] ?? '';
  const count = (c: string) => firstLine.split(c).length - 1;
  const delimiter = [',', ';', '\t'].reduce((best, c) => (count(c) > count(best) ? c : best), ',');
  try {
    return parseCsv(buf, { delimiter, columns: (h: string[]) => h.map(normHeader), skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  } catch (err) {
    throw new HttpError(400, `Could not parse CSV: ${(err as Error).message}`);
  }
}
