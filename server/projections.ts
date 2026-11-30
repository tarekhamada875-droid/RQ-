/** Returns the Africa/Cairo calendar date for a supported timestamp value. */
function toValidDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  if (value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function') {
    try {
      const date = value.toDate();
      return date instanceof Date && Number.isFinite(date.getTime()) ? date : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Returns the Africa/Cairo calendar date for a supported timestamp value. */
export function getCairoDateKey(value: unknown): string {
  const date = toValidDate(value);
  if (!date) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

const CAIRO_DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const CAIRO_BOUNDARY_SEARCH_RADIUS_MS = 36 * 60 * 60 * 1000;

function cairoDayStart(dateKey: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) throw new Error('INVALID_DATE');
  const nominalUtc = new Date(`${dateKey}T00:00:00.000Z`);
  if (!Number.isFinite(nominalUtc.getTime()) || nominalUtc.toISOString().slice(0, 10) !== dateKey) {
    throw new Error('INVALID_DATE');
  }

  // Find the first instant whose Cairo-local calendar key is dateKey. This
  // respects seasonal offset changes and dates whose local midnight is skipped.
  let low = nominalUtc.getTime() - CAIRO_BOUNDARY_SEARCH_RADIUS_MS;
  let high = nominalUtc.getTime() + CAIRO_BOUNDARY_SEARCH_RADIUS_MS;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (getCairoDateKey(new Date(middle)) >= dateKey) high = middle;
    else low = middle + 1;
  }

  const boundary = new Date(low);
  if (getCairoDateKey(boundary) !== dateKey) throw new Error('INVALID_DATE');
  return boundary;
}

/** Returns the actual Africa/Cairo interval for a local YYYY-MM-DD business day. */
export function getCairoDayBounds(dateKey: string): { start: Date; end: Date } {
  const nominalUtc = new Date(`${dateKey}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !Number.isFinite(nominalUtc.getTime()) || nominalUtc.toISOString().slice(0, 10) !== dateKey) {
    throw new Error('INVALID_DATE');
  }
  const nextDateKey = new Date(nominalUtc.getTime() + CAIRO_DAY_MILLISECONDS).toISOString().slice(0, 10);
  return { start: cairoDayStart(dateKey), end: cairoDayStart(nextDateKey) };
}

/**
 * calculateDailyProjection retired with the movement diary (owner decision
 * 2026-11-30, D5): its only production consumers were the two admin
 * maintenance endpoints that healed counters from diary-event math. With
 * diary events gone, a rebuild would heal good counters to wrong zeros —
 * the endpoints and this projection both retired together. The Cairo-day
 * helpers above stay: the hot path's date rules depend on them.
 */
