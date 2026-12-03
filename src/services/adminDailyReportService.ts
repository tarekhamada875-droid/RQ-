import { apiFetch } from '../api/apiClient';
import type { ActivityLog } from '../types';

const DAY_LOGS_PAGE_SIZE = 100;
// Defensive cap on 'all'-mode pagination: 500 pages x 100 = 50k logs in one
// day would already be a runaway dataset; failing loudly beats looping forever.
const DAY_LOGS_MAX_PAGES = 500;

function withGarageScope(garageId: string, path: string): string {
  return `/api/garages/${encodeURIComponent(garageId)}${path}`;
}

export const adminDailyReportService = {
  /**
   * Per-day operation counts for the requested date ids (YYYY-MM-DD), served
   * by GET /api/garages/:id/reports/day-counts (one Worker round-trip instead
   * of one Firestore count query per day from the browser).
   */
  getMonthDayCounts: async (garageId: string, dateIds: string[]): Promise<Record<string, number>> => {
    if (dateIds.length === 0) return {};
    const params = new URLSearchParams({ days: dateIds.join(',') });
    const data = await apiFetch<{ success: boolean; data: { counts: Record<string, number> } }>(
      withGarageScope(garageId, `/reports/day-counts?${params.toString()}`)
    );
    return data.data?.counts ?? {};
  },

  /**
   * One day's activity logs, newest first.
   * mode 'latest' = the newest 200 (single fetch, Worker-capped).
   * mode 'all' = every log of the day, walking cursor pages until exhausted.
   */
  getDayLogs: async (garageId: string, dateId: string, mode: 'latest' | 'all'): Promise<ActivityLog[]> => {
    if (mode === 'latest') {
      const params = new URLSearchParams({ dateId, mode: 'latest' });
      const data = await apiFetch<{ success: boolean; data: { logs: ActivityLog[] } }>(
        withGarageScope(garageId, `/reports/day-logs?${params.toString()}`)
      );
      return data.data?.logs ?? [];
    }

    const all: ActivityLog[] = [];
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < DAY_LOGS_MAX_PAGES; pageIndex += 1) {
      const params = new URLSearchParams({ dateId, mode: 'all', limit: String(DAY_LOGS_PAGE_SIZE) });
      if (cursor) params.set('cursor', cursor);
      const data = await apiFetch<{
        success: boolean;
        data: { logs: ActivityLog[]; nextCursor: string | null; hasMore: boolean };
      }>(withGarageScope(garageId, `/reports/day-logs?${params.toString()}`));
      all.push(...(data.data?.logs ?? []));
      if (!data.data?.hasMore || !data.data.nextCursor) return all;
      cursor = data.data.nextCursor;
    }
    throw new Error('DAY_LOGS_PAGINATION_LIMIT');
  },
};
