/**
 * D1 read port — the garage reports doors (Phase 3 PR 6): today-stats,
 * monthly-revenue, day-counts, day-logs. daily_stats serves the aggregates;
 * activity_logs serves the per-day counts and logs.
 */
import type { D1Db, Row } from '../repos/rows';
import { getDailyStatsDoc, listDailyStatsSince } from '../repos/dailyStats';
import { listActivityLogsInRange } from '../repos/activityLogs';
import { getCairoDayBounds } from '../../projections';
import { encodeFirestorePageCursor } from '../../firestorePagination';

/** GET /api/garages/:id/reports/today-stats — whole doc or honest null. */
export async function todayStatsDoor(
  db: D1Db,
  garageId: string,
  today: string
): Promise<{ garageId: string; dateId: string; stats: Row | null }> {
  const stats = await getDailyStatsDoc(db, garageId, today);
  return { garageId, dateId: today, stats };
}

/** GET /api/garages/:id/reports/monthly-revenue — rolling 30-day window. */
export async function monthlyRevenueDoor(
  db: D1Db,
  garageId: string,
  fromDateId: string
): Promise<{ garageId: string; totalRevenue: number; daysWithData: number }> {
  const docs = await listDailyStatsSince(db, garageId, fromDateId);
  let totalRevenue = 0;
  let daysWithData = 0;
  for (const data of docs) {
    const revenue = Number(data.revenue || 0);
    if (revenue > 0 || Number(data.count || 0) > 0) daysWithData += 1;
    totalRevenue += revenue;
  }
  return { garageId, totalRevenue, daysWithData };
}

/**
 * GET /api/garages/:id/reports/day-counts — ONE indexed scan + in-memory
 * bucketing (PR H, launch-freeze hardening). Request cost no longer grows
 * with the number of days requested: a single query covers the full
 * [minStart, maxEnd) span and JS buckets each timestamp into its day.
 */
export async function dayCountsDoor(
  db: D1Db,
  garageId: string,
  dateIds: string[]
): Promise<{ garageId: string; counts: Record<string, number> }> {
  // Initialize every requested day to 0 so the result always contains all
  // requested dateIds (same behavior as the old per-day COUNT loop).
  const counts: Record<string, number> = {};
  for (const dateId of dateIds) {
    counts[dateId] = 0;
  }

  // Compute the [start, end) bounds for each requested day once, and find
  // the overall [minStart, maxEnd) scan range.
  const dayBounds = dateIds.map((dateId) => {
    const { start, end } = getCairoDayBounds(dateId);
    return { dateId, startMs: start.getTime(), endMs: end.getTime() };
  });
  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const b of dayBounds) {
    if (b.startMs < minStart) minStart = b.startMs;
    if (b.endMs > maxEnd) maxEnd = b.endMs;
  }

  // Single indexed scan over (garageId, timestamp) — selects ONLY the
  // timestamp column so the scan stays light regardless of payload size.
  const result = await db.prepare(
    'SELECT timestamp FROM activity_logs WHERE garageId = ? AND timestamp >= ? AND timestamp < ?'
  ).bind(garageId, minStart, maxEnd).all();
  const rows = (result.results || []) as Array<{ timestamp: number }>;

  // Bucket each timestamp into its day. Rows are guaranteed to fall inside
  // exactly one day's [start, end) bounds because Cairo days are contiguous
  // and non-overlapping.
  for (const row of rows) {
    const ts = Number(row.timestamp);
    for (const b of dayBounds) {
      if (ts >= b.startMs && ts < b.endMs) {
        counts[b.dateId] += 1;
        break;
      }
    }
  }

  return { garageId, counts };
}

export interface DayLogsPayload {
  garageId: string;
  dateId: string;
  logs: Row[];
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * GET /api/garages/:id/reports/day-logs — 'latest' mode caps at 200 with no
 * pagination; 'all' mode pages with the shared opaque cursor contract.
 */
export async function dayLogsDoor(
  db: D1Db,
  garageId: string,
  dateId: string,
  mode: 'latest' | 'all',
  pageSize: number,
  cursor: { timestamp: number; id: string } | null,
  scope: string
): Promise<DayLogsPayload> {
  const { start, end } = getCairoDayBounds(dateId);
  if (mode === 'latest') {
    const page = await listActivityLogsInRange(db, garageId, start.getTime(), end.getTime(), 200, null);
    return { garageId, dateId, logs: page.docs, nextCursor: null, hasMore: false };
  }
  const page = await listActivityLogsInRange(db, garageId, start.getTime(), end.getTime(), pageSize, cursor);
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    nextCursor = encodeFirestorePageCursor(scope, last.timestamp, last.id);
  }
  return { garageId, dateId, logs: page.docs, nextCursor, hasMore: page.hasMore };
}
