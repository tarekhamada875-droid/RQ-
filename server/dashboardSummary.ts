import { parseMoneyAmount, parseSignedMoneyAmount } from './money';

export interface DashboardSummary {
  activeVehicleCount: number;
  entriesToday: number;
  exitsToday: number;
  grossRevenue: number;
  refundTotal: number;
  netRevenue: number;
  projectionVersion: 1;
}

export interface StoredDashboardSummary {
  dateId?: string;
  rebuiltAt?: string;
}

export type DashboardSummaryMoney = Pick<DashboardSummary, 'grossRevenue' | 'refundTotal' | 'netRevenue'>;

/** Normalizes stored money fields, returning null rather than serving corrupt totals. */
export function normalizeStoredDashboardMoney(value: unknown): DashboardSummaryMoney | null {
  if (!value || typeof value !== 'object') return null;
  const summary = value as Record<string, unknown>;
  const grossRevenue = parseMoneyAmount(summary.grossRevenue);
  const refundTotal = parseMoneyAmount(summary.refundTotal);
  const netRevenue = parseSignedMoneyAmount(summary.netRevenue);
  if (grossRevenue === null || refundTotal === null || netRevenue === null) return null;
  return { grossRevenue, refundTotal, netRevenue };
}

export function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isFreshDashboardSummary(
  summary: StoredDashboardSummary | null | undefined,
  today: string,
  now = Date.now(),
  maxAgeMs = 5 * 60 * 1000
): boolean {
  if (!summary?.dateId || summary.dateId !== today || !isValidDateKey(summary.dateId)) return false;
  const rebuiltAt = Date.parse(summary.rebuiltAt || '');
  return Number.isFinite(rebuiltAt) && rebuiltAt <= now && now - rebuiltAt <= maxAgeMs;
}
