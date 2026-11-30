import { describe, expect, it } from 'vitest';
import { buildGarageReportStatsFromDailyStats, pickReportsNoticeState } from './reports/garageReportStats';

// PR E (wiring audit): the reports fallback now derives its numbers from the
// ONE daily_stats doc the hot path maintains — not from check_out activity
// logs (the check-out route no longer writes them; the vehicle_exited domain
// event carries that data). These tests pin the mapping and the honest-zero
// behavior that replaced the old feed math.

describe('buildGarageReportStatsFromDailyStats', () => {
  it('derives exits and revenue from the day doc the hot path maintains', () => {
    const stats = buildGarageReportStatsFromDailyStats({
      dateId: '2026-11-30',
      count: 4,
      revenue: 85,
      report: { hourlyExited: 1, overnightExited: 1 },
      reportAggregateVersion: 1
    });

    expect(stats.totalExited).toBe(2);
    expect(stats.hourlyExited).toBe(1);
    expect(stats.overnightExited).toBe(1);
    expect(stats.todayRevenue).toBe(85);
  });

  it('treats a doc without the report aggregate as zeros for exits, revenue intact', () => {
    const stats = buildGarageReportStatsFromDailyStats({ revenue: 12, count: 3 });
    expect(stats).toEqual({ totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 12 });
  });

  // Regression guard for the "2900 revenue next to 0 exits" bug class: a
  // missing/quiet doc must read as zeros — never a stale garage counter.
  it('reports honest zeros for a missing doc and clamps garbage values to 0', () => {
    expect(buildGarageReportStatsFromDailyStats(null)).toEqual({ totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 });
    expect(buildGarageReportStatsFromDailyStats(undefined)).toEqual({ totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 });
    expect(buildGarageReportStatsFromDailyStats({ revenue: -5, report: { hourlyExited: -2 } }))
      .toEqual({ totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 });
  });

  it('falls back to zero for non-numeric aggregate fields', () => {
    const stats = buildGarageReportStatsFromDailyStats({
      revenue: 'abc',
      report: { hourlyExited: null, overnightExited: 'x' }
    });
    expect(stats).toEqual({ totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 });
  });
});

describe('pickReportsNoticeState', () => {
  it('prefers the fresh server summary over the fallback', () => {
    expect(pickReportsNoticeState(true)).toBe('fresh_summary');
  });

  it('uses the day-doc fallback when the summary is unavailable — no truncation state exists anymore', () => {
    expect(pickReportsNoticeState(false)).toBe('fallback');
  });
});
