export function normalizeDigits(value: unknown): string {
  if (!value) return '';
  return String(value).replace(/[\u0660-\u0669\u06F0-\u06F9٫]/g, (char) => {
    if (char === '٫') return '.';
    const code = char.charCodeAt(0);
    if (code >= 1632 && code <= 1641) return String(code - 1632);
    if (code >= 1776 && code <= 1785) return String(code - 1776);
    return char;
  });
}

export function normalizePhone(value: unknown): string {
  return normalizeDigits(String(value || '').trim()).replace(/[^\d+]/g, '');
}
