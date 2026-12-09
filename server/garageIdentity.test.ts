import { describe, expect, it } from 'vitest';

// Phase 1.3 of the owner connected-audit fix plan (2026-12-05): the Worker
// enforced PIN uniqueness but NOT garage name/phone uniqueness — the only
// guard was client-side against a partially-paginated list, so duplicates
// (Arabic name variants, phones on unloaded pages, a delegate's phone used
// for a garage) slipped through. Garage identity-conflict scanning now lives
// in server/db/writePort/garageCreateWrites.ts (D1); server/garageIdentity.ts
// keeps the shared Arabic name normalization they both rely on.

import { normalizeArabicNameKey } from './garageIdentity';

describe('normalizeArabicNameKey', () => {
  it('collapses Alef variants so جراج أحمد and جراج احمد produce the same key', () => {
    expect(normalizeArabicNameKey('جراج أحمد'))
      .toBe(normalizeArabicNameKey('جراج احمد'));
  });

  it('collapses Teh Marbuta with Heh and Alef Maksura with Yeh', () => {
    expect(normalizeArabicNameKey('مكتبة النور'))
      .toBe(normalizeArabicNameKey('مكتبه النور'));
    expect(normalizeArabicNameKey('مصطفى العلي'))
      .toBe(normalizeArabicNameKey('مصطفي العلي'));
  });

  it('collapses internal whitespace and trims', () => {
    expect(normalizeArabicNameKey('  جراج   النور  '))
      .toBe(normalizeArabicNameKey('جراج النور'));
  });

  it('is case-insensitive for latin text and empty for non-strings', () => {
    expect(normalizeArabicNameKey('El-Nour GARAGE')).toBe('el-nour garage');
    expect(normalizeArabicNameKey(undefined)).toBe('');
    expect(normalizeArabicNameKey(null)).toBe('');
  });
});
