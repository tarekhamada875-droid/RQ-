/**
 * Pure functions and types for the garage reports view.
 *
 * Extracted from GarageReportsView.tsx (Stage 2 of the structural refactor)
 * so the math can be tested in isolation without importing React.
 *
 * PR E (wiring audit): the old feed-based fallback (buildGarageReportStats
 * over check_out activity logs) is retired together with the check-out route's
 * duplicate activity_logs write, and the fallback numbers come from the ONE
 * daily_stats doc the hot path maintains on every exit (revenue + per-type
 * report aggregate). Because the Worker summary read serves that same doc,
 * the fallback and the fresh summary can no longer disagree, and the feed's
 * 50-row truncation warning (the F-6 band-aid) is gone with its cause.
 * (Owner decision 2026-11-30, D5: the movement diary those logs once
 * duplicated is retired entirely.)
 *
 * Nothing in this file depends on React. All functions are pure — same
 * inputs always produce the same output, no side effects.
 */

export interface GarageReportFallbackStats {
  totalExited: number;
  hourlyExited: number;
  overnightExited: number;
  todayRevenue: number;
}

type ReportsNoticeState = 'fresh_summary' | 'fallback';

/**
 * Decide which notice to show at the top of the reports page.
 *
 * - 'fresh_summary' — authoritative server summary is available.
 * - 'fallback'      — the day's daily_stats doc is used. The read is a single
 *   authoritative doc (never a truncated feed), so there is no "may be
 *   incomplete" state anymore.
 */
export function pickReportsNoticeState(freshSummaryAvailable: boolean): ReportsNoticeState {
  return freshSummaryAvailable ? 'fresh_summary' : 'fallback';
}

/**
 * Derive the daily report's fallback stats from the day's daily_stats doc.
 *
 * The doc is written by the hot path: `revenue` accumulates every check-out's
 * charge and `report` (reportAggregateVersion 1) counts hourly/overnight
 * exits. Zeros are honest values here: no doc (quiet day) and no aggregate
 * field both mean "no recorded activity", never "stale counter" — the old
 * "2900 revenue next to 0 exits" bug class cannot recur because this reader
 * never touches the garage doc's todayRevenue counter.
 */
export function buildGarageReportStatsFromDailyStats(
  dailyStats: Record<string, any> | null | undefined,
): GarageReportFallbackStats {
  const data = dailyStats || {};
  const hourlyExited = Math.max(0, Number(data.report?.hourlyExited) || 0);
  const overnightExited = Math.max(0, Number(data.report?.overnightExited) || 0);
  return {
    totalExited: hourlyExited + overnightExited,
    hourlyExited,
    overnightExited,
    todayRevenue: Math.max(0, Number(data.revenue) || 0)
  };
}
