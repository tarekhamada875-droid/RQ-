import { describe, expect, it } from 'vitest';


import { isGrowthCleanupWindow } from './growthCleanup';

describe('growthCleanup — once-a-day Cairo window gate (audit 2026-11-21)', () => {
  it('is open at the window start and through the last gated minute (winter)', () => {
    // Cairo is UTC+2 in winter: 04:00 Cairo = 02:00 UTC.
    expect(isGrowthCleanupWindow(new Date('2026-01-15T02:00:00.000Z'))).toBe(true);
    expect(isGrowthCleanupWindow(new Date('2026-01-15T02:04:00.000Z'))).toBe(true);
    // The gate works on whole Cairo minutes — 04:04:59 is still inside.
    expect(isGrowthCleanupWindow(new Date('2026-01-15T02:04:59.000Z'))).toBe(true);
  });

  it('is closed before and after the window, and during the day (winter)', () => {
    expect(isGrowthCleanupWindow(new Date('2026-01-15T01:59:59.000Z'))).toBe(false);
    expect(isGrowthCleanupWindow(new Date('2026-01-15T02:05:00.000Z'))).toBe(false);
    expect(isGrowthCleanupWindow(new Date('2026-01-15T11:30:00.000Z'))).toBe(false);
  });

  it('stays pinned to Cairo wall-clock time through the DST summer phase', () => {
    // Cairo is UTC+3 in summer: 04:00 Cairo = 01:00 UTC. A gate keyed on
    // plain UTC hours would fire an hour early/late after the DST shift.
    expect(isGrowthCleanupWindow(new Date('2026-07-15T01:00:00.000Z'))).toBe(true);
    expect(isGrowthCleanupWindow(new Date('2026-07-15T01:04:59.000Z'))).toBe(true);
    expect(isGrowthCleanupWindow(new Date('2026-07-15T00:59:59.000Z'))).toBe(false);
    expect(isGrowthCleanupWindow(new Date('2026-07-15T01:05:00.000Z'))).toBe(false);
    // The winter wall-clock UTC time must NOT match in summer.
    expect(isGrowthCleanupWindow(new Date('2026-07-15T02:00:00.000Z'))).toBe(false);
  });
});
