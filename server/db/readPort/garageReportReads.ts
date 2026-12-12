/**
 * D1 read port — the garage reports doors (Phase 3 PR 6): today-stats and
 * monthly-revenue. daily_stats serves the aggregates.
 *
 * PR J (2026-12-12, final pre-freeze cleanup): dayCountsDoor and dayLogsDoor
 * were deleted along with the admin daily-report screen. The today-stats and
 * monthly-revenue doors stay — the garage reports view uses them.
 */
import type { D1Db, Row } from '../repos/rows';
import { getDailyStatsDoc, listDailyStatsSince } from '../repos/dailyStats';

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
