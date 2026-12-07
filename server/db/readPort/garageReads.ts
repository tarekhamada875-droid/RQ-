/**
 * D1 read port — garage detail, list/search, and dashboard summary
 * (Phase 3 PR 6).
 *
 * Each door returns EXACTLY the payload its Firestore route returns (or a
 * discriminated not-found the route maps to the same 404 body), so the route
 * handler only chooses the backend and wraps it in c.json.
 */
import type { D1Db, Row } from '../repos/rows';
import { getGarageDoc, listGaragesPage, searchGaragesByPrefix, updateGarageFields } from '../repos/garages';
import { getDailyStatsDoc } from '../repos/dailyStats';
import { getMaintainedSummaryDoc } from '../repos/maintainedSummary';
import { isUsableMaintainedSummary, readMaintainedCount } from '../../workerMaintenance';
import { safeDateMillis } from '../../workerReadHelpers';
import { normalizeArabicNameKey } from '../../garageIdentity';
import { encodeFirestorePageCursor } from '../../firestorePagination';

export type DoorResult =
  | { ok: true; payload: Row }
  | { ok: false; error: string; status: number };

/** GET /api/garages/:id — full doc passthrough; null maps to GARAGE_NOT_FOUND. */
export async function garageDetailDoor(
  db: D1Db,
  id: string
): Promise<{ garage: Row } | null> {
  const garage = await getGarageDoc(db, id);
  return garage ? { garage } : null;
}

const SEARCH_PAGE_SIZE = 50;
const SEARCH_RESULT_CAP = 50;

/** GET /api/garages search mode — prefix hits, pending excluded, newest first. */
export async function garageSearchDoor(
  db: D1Db,
  field: 'nameKey' | 'phone',
  prefix: string
): Promise<{ garages: Row[]; hasMore: boolean; nextCursor: string | null }> {
  const rows = await searchGaragesByPrefix(db, field, prefix, SEARCH_PAGE_SIZE);
  const garages = rows
    .filter((doc) => doc.status !== 'pending')
    .sort((a, b) => safeDateMillis(b.createdAt) - safeDateMillis(a.createdAt))
    .slice(0, SEARCH_RESULT_CAP);
  return { garages, hasMore: false, nextCursor: null };
}

/**
 * GET /api/garages page mode — the paged list plus the two per-garage
 * touches the Firestore path applies: the opportunistic nameKey backfill
 * for pre-#990 docs, and the maintained-summary carsInside override
 * (ISSUE 3 — the doc-stored counter drifts; the transactionally maintained
 * one is authoritative, floored at zero).
 */
export async function garageListPageDoor(
  db: D1Db,
  pageSize: number,
  cursorId: string | null,
  createdByDelegateId: string | null,
  scope: string
): Promise<{ garages: Row[]; hasMore: boolean; nextCursor: string | null }> {
  const page = await listGaragesPage(db, pageSize, cursorId, createdByDelegateId);
  const garages = page.docs;
  for (const garage of garages) {
    if (!garage.nameKey && typeof garage.name === 'string' && garage.name) {
      const healedNameKey = normalizeArabicNameKey(garage.name);
      if (healedNameKey) {
        garage.nameKey = healedNameKey;
        // The Firestore path backfills via waitUntil (fire-and-forget). The
        // D1 write is a single indexed UPDATE; doing it inline keeps the
        // same eventual state and never fails the list.
        await updateGarageFields(db, String(garage.id), { nameKey: healedNameKey }).catch(() => {});
      }
    }
    const summary = await getMaintainedSummaryDoc(db, String(garage.id), 'current');
    if (summary && isUsableMaintainedSummary(summary, ['carsInside'])) {
      garage.carsInside = readMaintainedCount(summary, 'carsInside');
    }
  }
  let nextCursor: string | null = null;
  if (page.hasMore && garages.length > 0) {
    const last = garages[garages.length - 1];
    nextCursor = encodeFirestorePageCursor(scope, last.id, String(last.id));
  }
  return { garages, hasMore: page.hasMore, nextCursor };
}

/**
 * GET /api/garages/:id/dashboard-summary — served from the maintained daily
 * summary (single source of truth); 404 DASHBOARD_SUMMARY_NOT_READY when the
 * garage has no maintained daily doc (no operations yet today).
 */
export async function dashboardSummaryDoor(
  db: D1Db,
  garageId: string,
  today: string
): Promise<DoorResult> {
  const garage = await getGarageDoc(db, garageId);
  if (!garage) return { ok: false, error: 'GARAGE_NOT_FOUND', status: 404 };
  const dailyStats = await getDailyStatsDoc(db, garageId, today);
  const report = dailyStats?.reportAggregateVersion === 1 && dailyStats.report
    ? dailyStats.report
    : undefined;
  const [maintainedDaily, maintainedCurrent] = await Promise.all([
    getMaintainedSummaryDoc(db, garageId, `daily_${today}`),
    getMaintainedSummaryDoc(db, garageId, 'current')
  ]);
  const activeVehicleCount = isUsableMaintainedSummary(maintainedCurrent, ['carsInside'])
    ? readMaintainedCount(maintainedCurrent, 'carsInside')
    : readMaintainedCount(garage, 'carsInside');
  if (!maintainedDaily) {
    return { ok: false, error: 'DASHBOARD_SUMMARY_NOT_READY', status: 404 };
  }
  const summary: Row = {
    activeVehicleCount,
    entriesToday: readMaintainedCount(maintainedDaily, 'todayEntries'),
    exitsToday: readMaintainedCount(maintainedDaily, 'todayExits'),
    grossRevenue: Number(maintainedDaily.todayRevenue || 0),
    refundTotal: 0,
    netRevenue: Number(maintainedDaily.todayRevenue || 0),
    garageId,
    dateId: today,
    rebuiltAt: new Date().toISOString(),
    source: 'maintained_daily_summary',
    ...(report ? { report } : {})
  };
  return { ok: true, payload: { garageId, summary } };
}
