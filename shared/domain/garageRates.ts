export interface GarageRateSelection {
  hourlyRate: number;
  overnightRate: number;
  hasPaidRate: boolean;
  showBoth: boolean;
  showOnlyHourly: boolean;
  showOnlyOvernight: boolean;
}

export function normalizeGarageRate(value: unknown, fallback = 0): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function selectGarageRates(hourlyRate: unknown, overnightRate: unknown): GarageRateSelection {
  const hourly = normalizeGarageRate(hourlyRate);
  const overnight = normalizeGarageRate(overnightRate);
  const hasPaidRate = hourly > 0 || overnight > 0;
  return {
    hourlyRate: hourly,
    overnightRate: overnight,
    hasPaidRate,
    showBoth: hourly > 0 && overnight > 0,
    showOnlyHourly: hourly > 0 && overnight === 0,
    showOnlyOvernight: hourly === 0 && overnight > 0
  };
}
