/**
 * incomeExport — CSV export for the admin Income page (الدخل),
 *
 * Read economy (docs/PROJECT.md): exporting re-walks the existing paged
 * history door (GET /api/admin/income/history), so the cost is exactly
 * 1 read per ledger row (+ legacy garage-name lookups) and it only burns
 * coins when the owner actually presses a button. Nothing here is polled
 * or prefetched. Pages of 100 are a transport detail only (server clamps
 * at MAX_FIRESTORE_PAGE_SIZE = 100) — per-row coin cost is unchanged, we
 * just halve the number of round trips.
 *
 * INCOME_EXPORT_MAX_ROWS is a runaway guard: a 20-year ledger can never
 * silently walk into millions of rows. If the cap bites, the CSV
 * says so clearly (honest records — never a silently partial tax file).
 */
import type { AdminIncomeRow } from '../services/adminIncomeService';
import { safeDate } from './dates';

export const INCOME_EXPORT_MAX_ROWS = 5000;
export const INCOME_EXPORT_PAGE_SIZE = 100;

const CAIRO_TZ = 'Africa/Cairo';

/** One source of truth for income source labels (UI chips, CSV). */
export const incomeSourceLabel = (source: string | undefined): string => {
  if (source === 'package_sale') return 'بيع باقة';
  if (source === 'admin_entered_grant') return 'إضافة يدوية';
  return 'شحن باقة';
};

const roundMoney2 = (value: number): number => Math.round(value * 100) / 100;

/** Excel-friendly timestamp: Latin digits, Cairo timezone, sortable-ish. */
const formatCsvTimestamp = (timestamp: unknown): string => {
  const date = safeDate(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
    timeZone: CAIRO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
};

/** Stable ASCII filename date (YYYY-MM-DD) pinned to Cairo. */
const formatFileDate = (date: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

export const incomeCsvFilename = (generatedAt: Date): string =>
  `سجل-الدخل-${formatFileDate(generatedAt)}.csv`;

const escapeCsvCell = (value: unknown): string => {
  if (value === null || value === undefined) return '""';
  return `"${String(value).replace(/"/g, '""')}"`;
};

/**
 * Full money-in CSV (UTF-8 BOM so Excel opens Arabic correctly, CRLF rows,
 * every cell quoted). Plain numbers — no Arabic digits — so the file stays
 * sortable and filterable in Excel.
 */
export const buildIncomeCsv = (rows: AdminIncomeRow[]): string => {
  const headers = ['التاريخ', 'الجراج', 'المبلغ (ج.م)', 'الأيام المضافة', 'المصدر', 'البيان'];
  const lines = rows.map((row) => [
    formatCsvTimestamp(row.occurredAt),
    row.garageName || 'جراج',
    String(roundMoney2(Number(row.paymentAmountEgp ?? 0))),
    String(roundMoney2(Number(row.amount ?? 0))),
    incomeSourceLabel(row.source),
    row.reason || '',
  ].map(escapeCsvCell).join(','));
  return '\uFEFF' + [headers.map(escapeCsvCell).join(','), ...lines].join('\r\n');
};

interface IncomePage {
  rows: AdminIncomeRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

/**
 * Walks the paged history door until it runs dry or the runaway cap bites.
 * The fetcher is injected so tests stay pure and the coin cost stays
 * exactly the door's own cost (1 read per row).
 */
export const fetchAllIncomeRows = async (
  fetchPage: (cursor: string | null) => Promise<IncomePage>,
  // Injectable for tests; production always walks with the full cap.
  maxRows: number = INCOME_EXPORT_MAX_ROWS
): Promise<{ rows: AdminIncomeRow[]; truncated: boolean }> => {
  const rows: AdminIncomeRow[] = [];
  let cursor: string | null = null;
  while (true) {
    const page = await fetchPage(cursor);
    const incoming = page.rows || [];
    const room = maxRows - rows.length;
    if (incoming.length > room) {
      rows.push(...incoming.slice(0, room));
      return { rows, truncated: true };
    }
    rows.push(...incoming);
    if (!page.hasMore || !page.nextCursor) return { rows, truncated: false };
    if (rows.length >= INCOME_EXPORT_MAX_ROWS) return { rows, truncated: true };
    cursor = page.nextCursor;
  }
};

/** Download a CSV string as a file (Blob + temp link). */
export const downloadIncomeCsv = (csv: string, filename: string): void => {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Give the browser a beat to start the download before revoking.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};
