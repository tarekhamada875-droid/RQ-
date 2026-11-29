import { describe, expect, it } from 'vitest';
import { isFreshDashboardSummary, isValidDateKey, normalizeStoredDashboardMoney } from './dashboardSummary';

describe('dashboard summary projections', () => {
  it('normalizes valid cached money and rejects corrupt stored dashboard money', () => {
    expect(normalizeStoredDashboardMoney({ grossRevenue: '20.50', refundTotal: 2, netRevenue: -1.25 }))
      .toEqual({ grossRevenue: 20.5, refundTotal: 2, netRevenue: -1.25 });
    expect(normalizeStoredDashboardMoney({ grossRevenue: Number.POSITIVE_INFINITY, refundTotal: 0, netRevenue: 0 })).toBeNull();
    expect(normalizeStoredDashboardMoney({ grossRevenue: 10, refundTotal: -1, netRevenue: 11 })).toBeNull();
  });

  it('accepts only real calendar date keys', () => {
    expect(isValidDateKey('2026-09-18')).toBe(true);
    expect(isValidDateKey('2026-02-29')).toBe(false);
    expect(isValidDateKey('2026-13-01')).toBe(false);
    expect(isValidDateKey('2026-9-18')).toBe(false);
  });

  it('rejects stale, future, or differently dated stored summaries', () => {
    const now = Date.parse('2026-09-18T12:00:00.000Z');
    expect(isFreshDashboardSummary({ dateId: '2026-09-18', rebuiltAt: '2026-09-18T11:58:00.000Z' }, '2026-09-18', now)).toBe(true);
    expect(isFreshDashboardSummary({ dateId: '2026-09-18', rebuiltAt: '2026-09-18T11:54:59.000Z' }, '2026-09-18', now)).toBe(false);
    expect(isFreshDashboardSummary({ dateId: '2026-09-17', rebuiltAt: '2026-09-18T11:59:00.000Z' }, '2026-09-18', now)).toBe(false);
    expect(isFreshDashboardSummary({ dateId: '2026-09-18', rebuiltAt: '2026-09-18T12:01:00.000Z' }, '2026-09-18', now)).toBe(false);
  });
});
