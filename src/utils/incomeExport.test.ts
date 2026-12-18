import { describe, expect, it } from 'vitest';
import {
  buildIncomeCsv,
  fetchAllIncomeRows,
  incomeCsvFilename,
  incomeSourceLabel
} from './incomeExport';
import type { AdminIncomeRow } from '../services/adminIncomeService';

const row = (overrides: Partial<AdminIncomeRow> = {}): AdminIncomeRow => ({
  id: 'r1',
  garageId: 'g1',
  garageName: 'جراج النور',
  amount: 100,
  paymentAmountEgp: 1000,
  occurredAt: '2026-11-20T10:00:00.000Z',
  reason: 'دفعة نقدية',
  source: 'admin_entered_grant',
  ...overrides,
});

describe('incomeSourceLabel', () => {
  it('maps every known source to its Arabic label', () => {
    expect(incomeSourceLabel('package_sale')).toBe('بيع باقة');
    expect(incomeSourceLabel('admin_entered_grant')).toBe('إضافة يدوية');
    expect(incomeSourceLabel(undefined)).toBe('شحن باقة');
    expect(incomeSourceLabel('something_new')).toBe('شحن باقة');
  });
});

describe('buildIncomeCsv', () => {
  it('starts with a UTF-8 BOM and Arabic headers', () => {
    const csv = buildIncomeCsv([row()]);
    expect(csv.charCodeAt(0)).toBe(0xFEFF);
    expect(csv).toContain('"التاريخ","الجراج","المبلغ (ج.م)","الأيام المضافة","المصدر","البيان"');
  });

  it('writes plain Excel-friendly numbers, not Arabic digits', () => {
    const csv = buildIncomeCsv([row({ paymentAmountEgp: 1234.5, amount: 100 })]);
    expect(csv).toContain('"1234.5"');
    expect(csv).toContain('"100"');
  });

  it('escapes quotes and commas in free-text cells', () => {
    const csv = buildIncomeCsv([row({ reason: 'دفع "نقدي", كامل' })]);
    expect(csv).toContain('"دفع ""نقدي"", كامل"');
  });

  it('uses CRLF line endings and one line per row plus header', () => {
    const csv = buildIncomeCsv([row({ id: 'r1' }), row({ id: 'r2' })]);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(3);
  });

  it('falls back to جراج when the legacy row has no stamped name', () => {
    const csv = buildIncomeCsv([row({ garageName: '' })]);
    expect(csv).toContain('"جراج"');
  });
});

describe('incomeCsvFilename', () => {
  it('is Arabic, dated, and has the csv extension', () => {
    const name = incomeCsvFilename(new Date('2026-11-23T09:30:00.000Z'));
    expect(name).toMatch(/^سجل-الدخل-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(name).toContain('2026-11-23');
  });
});

describe('fetchAllIncomeRows', () => {
  it('walks pages with the returned cursor and stops at the last page', async () => {
    const cursors: (string | null)[] = [];
    const fetchPage = async (cursor: string | null) => {
      cursors.push(cursor);
      if (cursor === null) {
        return { rows: [row({ id: 'r1' })], hasMore: true, nextCursor: 'CUR1' };
      }
      return { rows: [row({ id: 'r2' })], hasMore: false, nextCursor: null };
    };

    const { rows, truncated } = await fetchAllIncomeRows(fetchPage);
    expect(cursors).toEqual([null, 'CUR1']);
    expect(rows.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(truncated).toBe(false);
  });

  it('stops when the server says more but offers no cursor', async () => {
    const fetchPage = async () => ({ rows: [row()], hasMore: true, nextCursor: null });
    const { rows, truncated } = await fetchAllIncomeRows(fetchPage);
    expect(rows).toHaveLength(1);
    expect(truncated).toBe(false);
  });

  it('truncates mid-page when the runaway cap is reached', async () => {
    const smallFetch = async (cursor: string | null) => {
      if (cursor === null) return { rows: [row({ id: 'r1' }), row({ id: 'r2' })], hasMore: true, nextCursor: 'CUR1' };
      return { rows: [row({ id: 'r3' }), row({ id: 'r4' })], hasMore: false, nextCursor: null };
    };
    const { rows, truncated } = await fetchAllIncomeRows(smallFetch, 3);
    expect(rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(truncated).toBe(true);
  });

  it('reports no truncation when the ledger fits exactly in the cap', async () => {
    const fetchPage = async () => ({
      rows: [row({ id: 'r1' }), row({ id: 'r2' })],
      hasMore: false,
      nextCursor: null,
    });
    const { rows, truncated } = await fetchAllIncomeRows(fetchPage, 2);
    expect(rows).toHaveLength(2);
    expect(truncated).toBe(false);
  });
});
