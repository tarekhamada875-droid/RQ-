/**
 * Date / timestamp helpers shared across the client.
 */

import type { DateLike } from '../../shared/domain/dateInput';

export type { DateInput, DateLike } from '../../shared/domain/dateInput';

// Dates arrive as ISO strings or plain {seconds,nanoseconds} JSON from the
// Worker (BFF #926-#934) — the client no longer bundles the Firestore SDK, so
// Timestamp instances are handled structurally (toDate/seconds) instead of
// via an instanceof check.
export const safeDate = (date: unknown): Date => {
  if (!date) return new Date();
  if (date instanceof Date) {
    return isNaN(date.getTime()) || date.getTime() < 31536000000 ? new Date() : date;
  }
  if (typeof date === 'object') {
    const like = date as DateLike;
    if (typeof like.toDate === 'function') return like.toDate();

    // Handle Firestore internal object structure if passed directly
    const seconds = like.seconds;
    if (typeof seconds === 'number') {
      const millis = seconds * 1000 + Math.floor((like.nanoseconds || 0) / 1000000);
      return isNaN(millis) || millis < 31536000000 ? new Date() : new Date(millis);
    }
  }

  const d = new Date(date as string | number);
  // Specifically check for epoch (0) or invalid dates
  if (isNaN(d.getTime()) || d.getTime() < 31536000000) { // If before 1971, treat as 'now'
    return new Date();
  }
  return d;
};

const getGarageTimestamp = (g: { createdAt?: unknown } | null | undefined): number => {
  if (!g || !g.createdAt) return 0;
  const d = safeDate(g.createdAt);
  return isNaN(d.getTime()) ? 0 : d.getTime();
};

export const sortGaragesNewestFirst = <T extends { createdAt?: unknown }>(garages: T[]): T[] => {
  if (!Array.isArray(garages)) return [];
  return [...garages].sort((a, b) => getGarageTimestamp(b) - getGarageTimestamp(a));
};

/**
 * Arabic pluralization helper.
 *
 * Arabic grammar requires different noun forms based on the count:
 *   1        → singular (يوم)
 *   2        → dual (يومان)
 *   3–10     → plural (أيام، ساعات، دقائق)
 *   11+      → singular with the counted noun (11 يوم، 21 يوم)
 */
function arabicPlural(n: number, singular: string, dual: string, plural: string): string {
  if (n === 1) return singular;
  if (n === 2) return dual;
  if (n >= 3 && n <= 10) return plural;
  return singular; // 11+ uses singular form
}

const AR_DAY = (n: number) => arabicPlural(n, 'يوم', 'يومان', 'أيام');

// Arabic day pluralization for past-vehicle rows (receipts, reports).
export { AR_DAY };

const arTimeFormatter = new Intl.DateTimeFormat('ar-EG', { hour: 'numeric', minute: '2-digit' });
const arWeekdayFormatter = new Intl.DateTimeFormat('ar-EG', { weekday: 'long' });
const arDayMonthFormatter = new Intl.DateTimeFormat('ar-EG', { day: 'numeric', month: 'long' });

export const formatEntryTimeParts = (entryTime: unknown, referenceNow?: Date) => {
  const date = safeDate(entryTime);
  const now = referenceNow || new Date();

  const dMidnight = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const nowMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const diffDays = Math.round((nowMidnight.getTime() - dMidnight.getTime()) / (1000 * 60 * 60 * 24));

  const timeStr = arTimeFormatter.format(date);
  const dayName = arWeekdayFormatter.format(date);
  const dayMonth = arDayMonthFormatter.format(date);

  if (diffDays === 0) {
    return { main: timeStr, sub: null, isToday: true };
  } else if (diffDays === 1) {
    return { main: timeStr, sub: `امبارح ${dayName}`, sub2: dayMonth, isYesterday: true };
  } else {
    return { main: timeStr, sub: dayName, sub2: dayMonth, isPast: true };
  }
};

/**
 * Parse a `YYYY-MM-DD` date key into a local Date (midnight).
 *
 * - Empty / falsy input → `new Date()` (now), matching the originals.
 * - A 10-char `YYYY-MM-DD` string with `-` at positions 4 and 7 →
 *   `new Date(y, m-1, d)` (local midnight).
 * - Anything else → `safeDate(dateKey)` (the shared defensive fallback).
 */
export const parseDateKey = (dateKey: unknown): Date => {
  if (!dateKey) return new Date();
  if (typeof dateKey === 'string' && dateKey.length === 10 && dateKey[4] === '-' && dateKey[7] === '-') {
    const y = parseInt(dateKey.substring(0, 4), 10);
    const m = parseInt(dateKey.substring(5, 7), 10);
    const d = parseInt(dateKey.substring(8, 10), 10);
    if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
      return new Date(y, m - 1, d);
    }
  }
  return safeDate(dateKey);
};

/**
 * Format a Date into a `YYYY-MM-DD` date key (local time).
 * Co-located with `parseDateKey` so the key format has exactly one definition.
 */
export const formatDateKey = (date: Date): string => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};
