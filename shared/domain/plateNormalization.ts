import { normalizeDigits } from './textNormalization';

export function normalizePlateLetters(value: unknown): string {
  if (!value) return '';
  return String(value)
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي')
    .replace(/ؤ/g, 'و');
}

export function normalizePlateRaw(value: unknown): string {
  if (!value) return '';
  const normalized = normalizePlateLetters(normalizeDigits(value));
  let letters = '';
  let numbers = '';

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    if (char >= '0' && char <= '9') {
      if (numbers.length < 4) numbers += char;
    } else if ((char >= '\u0621' && char <= '\u064A') || (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z')) {
      if (letters.length < 4) letters += char.toUpperCase();
    }
  }

  return letters + numbers;
}
