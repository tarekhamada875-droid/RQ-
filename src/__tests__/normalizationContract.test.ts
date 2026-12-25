import { describe, expect, it } from 'vitest';
import { normalizeDigits as clientNormalizeDigits, normalizePhone as clientNormalizePhone } from '../utils/plates';
import { normalizeDigits as serverNormalizeDigits, normalizePhone as serverNormalizePhone } from '../../server/pinCrypto';
import { normalizeDigits as sharedNormalizeDigits, normalizePhone as sharedNormalizePhone } from '../../shared/domain/textNormalization';

const digitSamples = ['١2٣4٥6٧8٩0', '۱۲۳', '٫', '١٫٥', 'abc'];
const phoneSamples = ['+20 (100) 123-4567', '+٢٠١٠٠١٢٣٤٥٦٧', '٠١٠-١٢٣٤-٥٦٧٨', '', '   ', '١٫٥'];

describe('normalization contract', () => {
  it('uses the same digit normalization on client and server', () => {
    for (const sample of digitSamples) {
      expect(serverNormalizeDigits(sample)).toBe(clientNormalizeDigits(sample));
    }
  });

  it('uses the same phone normalization on client and server', () => {
    for (const sample of phoneSamples) {
      expect(serverNormalizePhone(sample)).toBe(clientNormalizePhone(sample));
    }
  });

  it('uses one canonical implementation on both sides', () => {
    expect(clientNormalizeDigits).toBe(sharedNormalizeDigits);
    expect(serverNormalizeDigits).toBe(sharedNormalizeDigits);
    expect(clientNormalizePhone).toBe(sharedNormalizePhone);
    expect(serverNormalizePhone).toBe(sharedNormalizePhone);
  });

  it('normalizes Arabic digits and decimal separators canonically', () => {
    expect(sharedNormalizeDigits('١۲3٫4')).toBe('123.4');
    expect(sharedNormalizePhone('+٢٠ (١) ٢٣٤')).toBe('+201234');
    expect(sharedNormalizePhone(null)).toBe('');
    expect(sharedNormalizePhone(undefined)).toBe('');
  });
});
