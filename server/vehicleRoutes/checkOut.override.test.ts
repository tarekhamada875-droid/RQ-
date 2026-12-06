import { describe, expect, it } from 'vitest';
import { resolveManualPriceOverride } from './checkOut';

// Owner decision 2026-12-05 ("go do all what is parked"): the checkout request
// may carry a DISCOUNT-ONLY manual price override. These tests pin the
// money-critical boundary — the server, not the UI, is the authority here.
// A subscriber's computed cost is 0 and the grace window's computed cost is
// 0, so both are covered by the "computed cost 0 admits only override 0" rule.

describe('resolveManualPriceOverride', () => {
  it('returns null when no override is sent (normal checkout)', () => {
    expect(resolveManualPriceOverride(undefined, 60)).toBeNull();
    expect(resolveManualPriceOverride(null, 60)).toBeNull();
  });

  it('accepts a discount and rounds to 2 decimals', () => {
    expect(resolveManualPriceOverride(45, 60)).toBe(45);
    expect(resolveManualPriceOverride(0, 60)).toBe(0);
    expect(resolveManualPriceOverride(45.456, 60)).toBe(45.46);
    expect(resolveManualPriceOverride('30', 60)).toBe(30);
  });

  it('admits an override equal to the computed cost (charge as computed)', () => {
    expect(resolveManualPriceOverride(60, 60)).toBe(60);
  });

  it('rejects an override ABOVE the computed cost (discount-only)', () => {
    expect(() => resolveManualPriceOverride(61, 60)).toThrow('PRICE_OVERRIDE_INVALID');
    expect(() => resolveManualPriceOverride(0.01, 0)).toThrow('PRICE_OVERRIDE_INVALID');
  });

  it('rejects negatives and non-finite junk', () => {
    expect(() => resolveManualPriceOverride(-1, 60)).toThrow('PRICE_OVERRIDE_INVALID');
    expect(() => resolveManualPriceOverride(Number.NaN, 60)).toThrow('PRICE_OVERRIDE_INVALID');
    expect(() => resolveManualPriceOverride(Number.POSITIVE_INFINITY, 60)).toThrow('PRICE_OVERRIDE_INVALID');
    expect(() => resolveManualPriceOverride('abc', 60)).toThrow('PRICE_OVERRIDE_INVALID');
  });

  it('computed cost 0 (grace window / subscribers) admits only override 0', () => {
    expect(resolveManualPriceOverride(0, 0)).toBe(0);
    expect(() => resolveManualPriceOverride(5, 0)).toThrow('PRICE_OVERRIDE_INVALID');
  });
});
