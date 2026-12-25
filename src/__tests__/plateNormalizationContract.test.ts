import { describe, expect, it } from 'vitest';
import { getRawPlate, normalizeLetters as clientNormalizeLetters } from '../utils/plates';
import { normalizePlateRaw } from '../../server/validation';
import { normalizePlateRaw as sharedNormalizePlateRaw, normalizePlateLetters as sharedNormalizePlateLetters } from '../../shared/domain/plateNormalization';

const cases = [
  { input: 'أ ب ج ١٢٣٤', expected: 'ابج1234' },
  { input: 'ab ١٢', expected: 'AB12' },
  { input: 'abcd 12345', expected: 'ABCD1234' },
  { input: 'أ ۱۲۳', expected: 'ا123' },
  { input: '', expected: '' },
];

describe('plate normalization contract', () => {
  it('uses the same raw plate rule on client and server', () => {
    for (const { input, expected } of cases) {
      expect(normalizePlateRaw(input)).toBe(expected);
      expect(getRawPlate(input)).toBe(expected);
    }
  });

  it('uses one canonical raw plate implementation', () => {
    expect(getRawPlate).toBe(sharedNormalizePlateRaw);
    expect(normalizePlateRaw).toBe(sharedNormalizePlateRaw);
    expect(clientNormalizeLetters).toBe(sharedNormalizePlateLetters);
  });
});
