import { describe, expect, it } from 'vitest';
import { arabicAttemptsLeft, arabicCarsText, arabicDaysAfter } from './arabicPlurals';

describe('arabicDaysAfter', () => {
  it('uses the singular for 1', () => {
    expect(arabicDaysAfter(1)).toBe('يوم واحد');
  });

  it('uses the dual for 2', () => {
    expect(arabicDaysAfter(2)).toBe('يومين');
  });

  it('uses the plural for 3-10', () => {
    expect(arabicDaysAfter(3)).toBe('3 أيام');
    expect(arabicDaysAfter(10)).toBe('10 أيام');
  });

  it('uses the singular accusative for 11+', () => {
    expect(arabicDaysAfter(11)).toBe('11 يوماً');
    expect(arabicDaysAfter(30)).toBe('30 يوماً');
  });
});

describe('arabicAttemptsLeft', () => {
  it('picks the right form per count', () => {
    expect(arabicAttemptsLeft(1)).toBe('محاولة واحدة');
    expect(arabicAttemptsLeft(2)).toBe('محاولتين');
    expect(arabicAttemptsLeft(3)).toBe('3 محاولات');
  });
});

describe('arabicCarsText', () => {
  it('picks the right form per count', () => {
    expect(arabicCarsText(0)).toBe('٠ سيارات');
    expect(arabicCarsText(1)).toBe('سيارة واحدة');
    expect(arabicCarsText(2)).toBe('سيارتين');
    expect(arabicCarsText(7)).toBe('٧ سيارات');
    expect(arabicCarsText(25)).toBe('٢٥ سيارة');
  });
});
