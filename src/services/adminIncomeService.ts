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
  getIncomeSummary: (): Promise<AdminIncomeSummary> =>
    apiCall<AdminIncomeSummary>('/api/admin/income/summary'),

  getIncomeHistoryPage: async (cursor?: string | null, limit = 50): Promise<AdminIncomeHistoryPage> => {
    const cursorQuery = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    // The endpoint nests { rows, hasMore, nextCursor } inside data so the
    // single envelope unwrap in apiCall keeps the paging fields together.
    // Screens use the default 50-row page; the export walk passes 100
    // (server max) purely to halve round trips — per-row cost is unchanged.
    const page = await apiCall<AdminIncomeHistoryPage>(`/api/admin/income/history?limit=${limit}${cursorQuery}`);
    return {
      rows: page?.rows || [],
      hasMore: !!page?.hasMore,
      nextCursor: page?.nextCursor ?? null
    };
  }
};
