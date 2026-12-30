import { describe, expect, it } from 'vitest';
import {
  diffCairoDateKeys,
  getCairoDateKey,
  shiftCairoDateKey,
  shiftCairoDateKeyMonths,
} from './cairoDate';

const SAMPLES: Array<[string, string]> = [
  ['2026-01-15T00:00:00Z', '2026-01-15'],
  ['2026-01-15T21:59:59Z', '2026-01-15'],
  ['2026-01-15T22:00:00Z', '2026-01-16'],
  ['2026-04-24T20:59:59Z', '2026-04-24'],
  ['2026-04-24T21:00:01Z', '2026-04-25'],
  ['2026-07-15T20:30:00Z', '2026-07-15'],
  ['2026-10-29T20:59:59Z', '2026-10-29'],
  ['2026-10-29T21:00:01Z', '2026-10-29'],
  ['2026-10-29T23:30:00Z', '2026-10-30'],
  ['2026-11-21T12:34:56Z', '2026-11-21'],
];

describe('getCairoDateKey', () => {
  it('follows the Cairo day boundary and DST transitions, not UTC', () => {
    for (const [instant, expected] of SAMPLES) {
      expect(getCairoDateKey(new Date(instant))).toBe(expected);
    }
  });

  it('accepts timestamps, strings and defaults to now', () => {
    expect(getCairoDateKey(new Date('2026-11-21T12:34:56Z').getTime())).toBe('2026-11-21');
    expect(getCairoDateKey('2026-11-21T12:34:56Z')).toBe('2026-11-21');
    expect(getCairoDateKey()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('returns an empty string for invalid input instead of throwing', () => {
    expect(getCairoDateKey('not-a-date')).toBe('');
    expect(getCairoDateKey(NaN)).toBe('');
    expect(getCairoDateKey(null)).toBe('');
  });
});

describe('shiftCairoDateKey', () => {
  it('shifts calendar dates across month and leap-year boundaries', () => {
    expect(shiftCairoDateKey('2026-12-15', -29)).toBe('2026-11-16');
    expect(shiftCairoDateKey('2024-03-01', -1)).toBe('2024-02-29');
    expect(shiftCairoDateKey('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftCairoDateKey('2026-01-01', 1)).toBe('2026-01-02');
    expect(shiftCairoDateKey('not-a-date', 1)).toBe('');
  });
});

describe('Cairo calendar-date arithmetic', () => {
  it('shifts months using calendar dates rather than local time', () => {
    expect(shiftCairoDateKeyMonths('2026-01-15', 1)).toBe('2026-02-15');
    expect(shiftCairoDateKeyMonths('2024-02-15', 12)).toBe('2025-02-15');
    expect(shiftCairoDateKeyMonths('2026-03-01', -1)).toBe('2026-02-01');
    expect(shiftCairoDateKeyMonths('not-a-date', 1)).toBe('');
  });

  it('clamps month-end dates to the last day of the target month', () => {
    expect(shiftCairoDateKeyMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(shiftCairoDateKeyMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(shiftCairoDateKeyMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(shiftCairoDateKeyMonths('2026-12-31', 1)).toBe('2027-01-31');
    expect(shiftCairoDateKeyMonths('2026-01-31', 2)).toBe('2026-03-31');
    expect(shiftCairoDateKeyMonths('2026-09-30', 1)).toBe('2026-10-30');
  });

  it('measures whole Cairo calendar days across DST transitions', () => {
    expect(diffCairoDateKeys('2026-03-01', '2026-03-08')).toBe(7);
    expect(diffCairoDateKeys('2026-10-25', '2026-11-01')).toBe(7);
    expect(diffCairoDateKeys('2026-11-01', '2026-11-01')).toBe(0);
    expect(diffCairoDateKeys('not-a-date', '2026-11-01')).toBeNull();
  });
});
