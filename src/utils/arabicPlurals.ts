import { formatArabicDigits } from './plates';
import { formatNumberEn } from './money';

/**
 * Arabic count phrases (audit 2026-12-14, item 11): "متبقي 1 أيام" style
 * strings read broken. Arabic picks the noun form by count:
 *   1 → singular, 2 → dual, 3-10 → plural, 11+ → singular accusative.
 * Each helper returns a ready-made phrase so its sentence stays
 * grammatical in every case (prepositions change the dual's case, so the
 * phrases are built per use site).
 */
type ArabicCountForms = {
  one: string;
  two: string;
  few: (count: number) => string;
  many: (count: number) => string;
};

const arabicCountText = (count: number, forms: ArabicCountForms): string => {
  const n = Math.max(0, Math.floor(Math.abs(count)));
  if (n === 1) return forms.one;
  if (n === 2) return forms.two;
  if (n <= 10) return forms.few(n);
  return forms.many(n);
};

/** Days counted after "بعد" (genitive-safe): بعد يوم واحد / بعد يومين / بعد 5 أيام / بعد 15 يوماً. */
export const arabicDaysAfter = (days: number): string =>
  arabicCountText(days, {
    one: 'يوم واحد',
    two: 'يومين',
    few: (n) => `${formatNumberEn(n)} أيام`,
    many: (n) => `${formatNumberEn(n)} يوماً`,
  });

/** Login/PIN attempts left: محاولة واحدة / محاولتين / 3 محاولات. */
export const arabicAttemptsLeft = (attempts: number): string =>
  arabicCountText(attempts, {
    one: 'محاولة واحدة',
    two: 'محاولتين',
    few: (n) => `${formatNumberEn(n)} محاولات`,
    many: (n) => `${formatNumberEn(n)} محاولة`,
  });

/** Vehicles: سيارة واحدة / سيارتين / 5 سيارات / 15 سيارة. */
export const arabicCarsText = (cars: number): string =>
  arabicCountText(cars, {
    one: 'سيارة واحدة',
    two: 'سيارتين',
    few: (n) => `${formatArabicDigits(n)} سيارات`,
    many: (n) => `${formatArabicDigits(n)} سيارة`,
  });
