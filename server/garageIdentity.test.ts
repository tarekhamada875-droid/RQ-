import { describe, expect, it } from 'vitest';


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
