/**
 * Growth cleanup window helper.
 *
 * Firebase erasure PR 2 batch 10 (2026-12-08): the runGrowthCleanupOncePerDay
 * function and all its Firestore drain helpers were deleted — D1's nightly
 * TTL sweep (runNightlyTtlCleanupD1) replaced them. Only the pure
 * isGrowthCleanupWindow function survives: cloudflareWorker.ts uses it to
 * gate the D1 cron.
 */

export function isGrowthCleanupWindow(now: Date): boolean {
  const { hour, minute } = cairoClockParts(now);
  return hour === 4 && minute <= 4;
}

function cairoClockParts(now: Date): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(now);
  const [hour, minute] = parts.split(':').map((value) => Number.parseInt(value, 10));
  return { hour: Number.isFinite(hour) ? hour : -1, minute: Number.isFinite(minute) ? minute : -1 };
}
