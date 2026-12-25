/**
 * adminIncomeService — client calls for the admin Income page (الدخل),
 * owner feature 2026-11-23. On-demand only: both GETs fire when the screen
 * opens (no listener, no polling — read-economy rule, docs/PROJECT.md).
 *
 * The income total is a single SUM(priceEgp) over package_sales (D1); the
 * history is a paginated walk of the same table. The old Firestore-era
 * income-recount/alignment machinery and the `recounted` flag were removed
 * when the package model replaced credits — the route no longer returns
 * them.
 */
import { apiCall } from '../api/apiCall';
import { ApiError } from '../api/apiClient';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function invalidIncomeResponse(): never {
  throw new ApiError('INVALID_INCOME_RESPONSE', { code: 'INVALID_RESPONSE', status: 502 });
}

function parseIncomeSummary(value: unknown): AdminIncomeSummary {
  if (!isRecord(value) || typeof value.totalIncomeEgp !== 'number' || !Number.isFinite(value.totalIncomeEgp)) {
    return invalidIncomeResponse();
  }
  return { totalIncomeEgp: value.totalIncomeEgp };
}

function parseIncomeHistoryPage(value: unknown): AdminIncomeHistoryPage {
  if (!isRecord(value) || !Array.isArray(value.rows) || typeof value.hasMore !== 'boolean'
    || !(value.nextCursor === undefined || value.nextCursor === null || typeof value.nextCursor === 'string')) {
    return invalidIncomeResponse();
  }
  return {
    rows: value.rows as AdminIncomeRow[],
    hasMore: value.hasMore,
    nextCursor: value.nextCursor ?? null,
  };
}

interface AdminIncomeSummary {
  totalIncomeEgp: number;
}

export interface AdminIncomeRow {
  id: string;
  garageId?: string;
  garageName?: string;
  amount?: number;
  paymentAmountEgp?: number;
  occurredAt?: string;
  reason?: string;
  source?: string;
  packageName?: string;
  days?: number;
}

interface AdminIncomeHistoryPage {
  rows: AdminIncomeRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

export const adminIncomeService = {
  getIncomeSummary: async (): Promise<AdminIncomeSummary> =>
    parseIncomeSummary(await apiCall<unknown>('/api/admin/income/summary')),

  getIncomeHistoryPage: async (cursor?: string | null, limit = 50): Promise<AdminIncomeHistoryPage> => {
    const cursorQuery = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    // Screens use the default 50-row page; the export walk passes 100
    // (server max) purely to halve round trips — per-row cost is unchanged.
    const page = await apiCall<unknown>(`/api/admin/income/history?limit=${limit}${cursorQuery}`);
    return parseIncomeHistoryPage(page);
  }
};
