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

/** Returns YYYY-MM-DD for the current Egyptian business day, including Cairo DST. */
export function getCairoDateKey(value: unknown = new Date()): string {
  const date = toValidDate(value);
  if (!date) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseCairoDateKey(dateKey: string): Date | null {
  const match = DATE_KEY.exec(dateKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

function formatCairoDateKey(date: Date): string {
  if (!Number.isFinite(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

export function shiftCairoDateKey(dateKey: string, days: number): string {
  if (!Number.isInteger(days)) return '';
  const date = parseCairoDateKey(dateKey);
  if (!date) return '';
  date.setUTCDate(date.getUTCDate() + days);
  return formatCairoDateKey(date);
}

export function shiftCairoDateKeyMonths(dateKey: string, months: number): string {
  if (!Number.isInteger(months)) return '';
  const date = parseCairoDateKey(dateKey);
  if (!date) return '';
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDayOfMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDayOfMonth));
  return formatCairoDateKey(date);
}

export function diffCairoDateKeys(startDateKey: string, endDateKey: string): number | null {
  const start = parseCairoDateKey(startDateKey);
  const end = parseCairoDateKey(endDateKey);
  if (!start || !end) return null;
  return Math.round((end.getTime() - start.getTime()) / DAY_MS);
}
