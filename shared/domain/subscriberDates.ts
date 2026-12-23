export interface SubscriberDateRange {
  readonly startDate: string;
  readonly endDate: string;
}

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isCalendarDate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const match = DATE_KEY.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function dateKeyValue(value: string): number {
  const [year, month, day] = value.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

export function isValidSubscriberDateRange(dates: SubscriberDateRange): boolean {
  return isCalendarDate(dates.startDate) && isCalendarDate(dates.endDate) && dateKeyValue(dates.endDate) >= dateKeyValue(dates.startDate);
}
