import { describe, expect, it } from 'vitest';
import { normalizeGarageRate, selectGarageRates } from './garageRates';

describe('garage rates', () => {
  it('preserves an explicit zero and falls back only for missing or invalid values', () => {
    expect(normalizeGarageRate(0, 20)).toBe(0);
    expect(normalizeGarageRate('0', 20)).toBe(0);
    expect(normalizeGarageRate(undefined, 20)).toBe(20);
    expect(normalizeGarageRate(null, 20)).toBe(20);
    expect(normalizeGarageRate('not-a-number', 20)).toBe(20);
    expect(normalizeGarageRate(' ', 20)).toBe(20);
    expect(normalizeGarageRate(false, 20)).toBe(20);
    expect(normalizeGarageRate([], 20)).toBe(20);
    expect(normalizeGarageRate(-1, 20)).toBe(20);
  });

  it.each([
    { hourlyRate: 10, overnightRate: 0, showBoth: false, showOnlyHourly: true, showOnlyOvernight: false, hasPaidRate: true },
    { hourlyRate: 0, overnightRate: 20, showBoth: false, showOnlyHourly: false, showOnlyOvernight: true, hasPaidRate: true },
    { hourlyRate: 10, overnightRate: 20, showBoth: true, showOnlyHourly: false, showOnlyOvernight: false, hasPaidRate: true },
    { hourlyRate: 0, overnightRate: 0, showBoth: false, showOnlyHourly: false, showOnlyOvernight: false, hasPaidRate: false }
  ])('selects the check-in choices for $hourlyRate hourly and $overnightRate overnight', (expected) => {
    expect(selectGarageRates(expected.hourlyRate, expected.overnightRate)).toMatchObject(expected);
  });
});
