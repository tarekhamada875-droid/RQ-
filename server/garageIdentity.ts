/**
 * Arabic garage-name normalization — the identity key garages are deduped on.
 *
 * `normalizeArabicNameKey` collapses Alef variants, Teh Marbuta/Heh, Alef
 * Maksura/Yeh, latin case, and whitespace so "جراج أحمد" and "جراج احمد"
 * collide. The create/update doors and the D1 identity-conflict scan
 * (server/db/writePort/garageCreateWrites.ts) query against this key.
 */

export function normalizeArabicNameKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .toLowerCase()
    .replace(/[\u0623\u0625\u0622\u0627\u0629\u0647\u0649\u064a]/g, (m) => {
      if (m === '\u0629' || m === '\u0647') return '\u0647';
      if (m === '\u0649' || m === '\u064a') return '\u064a';
      return '\u0627';
    })
    .replace(/\s+/g, ' ')
    .trim();
}
