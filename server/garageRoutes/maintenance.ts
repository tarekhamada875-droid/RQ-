/**
 * Read-only consistency diagnostics & maintenance routes:
 *   - POST /api/garages/reconciliation          (diagnostic, no writes)
 *   - POST /api/garages/rebuild-projections     (recalc, writes summary copies)
 *
 * PR C (wiring audit): each counter copy has exactly one owner.
 *   - daily_stats/{date}  → hot path only (check-in/check-out/delete/renewal).
 *     The rebuild no longer merge-writes a different event math into it.
 *   - dashboard_summary/current → rebuild only (the stored-rebuild fallback
 *     the dashboard summary read serves when the maintained daily doc is
 *     missing; it had zero writers since the projection_buckets retirement).
 *   - maintained_summary/daily_{date} and maintained_summary/current → hot
 *     path increments, healed to absolute event-derived values by the rebuild.
 *
 * Bodies moved verbatim from server/garageRoutes.ts (audit Phase 3 file
 * split, 2026-11-19) — no logic changes. The shared day-scoped events
 * read cap (module-level in the original file) lives here now.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canRunGarageMaintenance, canMutateGarageOwnedData } from '../domain/authorization';
import { reconcileGarageState } from '../domain/garageReconciliation';
import { isValidDateKey } from '../dashboardSummary';
import { calculateDailyProjection, getCairoDateKey, getCairoDayBounds } from '../projections';
import { MAINTAINED_SUMMARY_VERSION } from '../workerMaintenance';
import { validateId } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';

/**
 * Audit fix (2026-11-21): counts inside vehicles with a 450-doc page loop —
 * the reconciliation route only needs the COUNT, but it used to fetch ALL
 * inside-vehicle documents unbounded (its sibling recalculate-cars-inside was
 * already paginated for the same reason: 1k+ inside vehicles would blow the
 * Worker's 128 MB cap / read budget).
 */
export async function countVehiclesInside(garageId: string): Promise<number> {
  const PAGE_SIZE = 450;
  let actualCount = 0;
  let lastDoc: any = null;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let query: any = adminDb.collection(`garages/${garageId}/vehicles`)
      .where('status', '==', 'inside')
      .orderBy('__name__')
      .limit(PAGE_SIZE);
    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }
    const pageSnap = await query.get();
    actualCount += pageSnap.docs.length;
    if (pageSnap.docs.length < PAGE_SIZE) break; // last page
    lastDoc = pageSnap.docs[pageSnap.docs.length - 1];
  }
  return actualCount;
}

// Defensive read cap for the three day-scoped `garages/{garageId}/events` queries
// (reconciliation, dashboard-summary rebuild, rebuild-projections). Day-bounding
// already constrains volume, but this prevents a runaway garage (e.g. a faulty
// importer) from consuming the entire 50K-read/day budget in a single request.
// Single-field auto-index on `occurredAt` handles range+orderBy on the same field;
// no composite index declaration is required in firestore.indexes.json.
const DAY_SCOPED_EVENTS_READ_CAP = 500;

export function registerGarageMaintenance(app: WorkerApp): void {
// Read-only consistency diagnostics & Event Ledger reconciliation.
app.post('/api/garages/reconciliation', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    if (!canRunGarageMaintenance(user, 'reconciliation')) {
      return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
    }

    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const garageId = validateId(body?.garageId, 'garageId', true);
    const garageRef = adminDb.doc(`garages/${garageId}`);
    const garageSnap = await garageRef.get();
    if (!garageSnap.exists) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);

    const today = getCairoDateKey(new Date());
    const { start: dayStart, end: nextDayStart } = getCairoDayBounds(today);
    const [insideCount, dailyStatsSnap, eventsSnap] = await Promise.all([
      countVehiclesInside(garageId),
      adminDb.doc(`garages/${garageId}/daily_stats/${today}`).get(),
      adminDb.collection(`garages/${garageId}/events`)
        .where('occurredAt', '>=', dayStart.toISOString())
        .where('occurredAt', '<', nextDayStart.toISOString())
        .orderBy('occurredAt', 'desc')
        .limit(DAY_SCOPED_EVENTS_READ_CAP)
        .get()
    ]);
    const reconciliation = reconcileGarageState({
      today,
      insideVehicleCount: insideCount,
      garage: garageSnap.data() || {},
      dailyStats: dailyStatsSnap.exists ? dailyStatsSnap.data() || {} : {},
      events: eventsSnap.docs.map((doc: any) => doc.data() || {})
    });

    // Audit fix (2026-11-21): a busy day (>500 events) silently computed
    // reconciliation from a PARTIAL event set. The flag lets callers detect
    // the truncation instead of trusting a wrong result.
    return c.json({ success: true, data: { garageId, date: today, eventReadTruncated: eventsSnap.size >= DAY_SCOPED_EVENTS_READ_CAP, ...reconciliation } });
  } catch (err: any) {
    console.error('[Worker Garage] Error in reconciliation:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});

app.post('/api/garages/rebuild-projections', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    if (!canRunGarageMaintenance(user, 'rebuild-projections')) {
      return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
    }

    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const { garageId, date } = body || {};
    if (!garageId || !adminDb) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);

    const targetDate = date || getCairoDateKey(new Date());
    if (!isValidDateKey(targetDate)) return c.json({ success: false, error: 'INVALID_DATE' }, 400);

    const garageRef = adminDb.doc(`garages/${garageId}`);
    const { start: dayStart, end: nextDayStart } = getCairoDayBounds(targetDate);
    const [garageSnap, eventsSnap] = await Promise.all([
      garageRef.get(),
      adminDb.collection(`garages/${garageId}/events`)
        .where('occurredAt', '>=', dayStart.toISOString())
        .where('occurredAt', '<', nextDayStart.toISOString())
        .orderBy('occurredAt', 'asc')
        .limit(DAY_SCOPED_EVENTS_READ_CAP)
        .get()
    ]);
    if (!garageSnap.exists) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);

    // A4 (2026-11-30): a recalc/rebuild during an in-progress deletion would
    // recreate dashboard_summary and maintained_summary AFTER the cleanup
    // job has swept them — the exact orphan this guard prevents elsewhere.
    if (!canMutateGarageOwnedData(garageSnap.data() || {})) {
      return c.json({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' }, 409);
    }

    // Audit fix (2026-11-21), promoted to a hard guard in PR C: a recalc
    // built from a PARTIAL event set would overwrite good counters with
    // silently-wrong numbers. Refuse to write instead of writing wrong.
    if (eventsSnap.size >= DAY_SCOPED_EVENTS_READ_CAP) {
      return c.json({ success: false, error: 'EVENT_READ_TRUNCATED' }, 409);
    }

    const projection = calculateDailyProjection(
      eventsSnap.docs.map((doc: any) => doc.data() || {}),
      targetDate
    );
    const actualCount = await countVehiclesInside(garageId);
    const rebuiltAt = new Date().toISOString();

    // The rebuild owns dashboard_summary/current and heals the maintained
    // summaries to the event-derived truth. daily_stats is NOT touched.
    await Promise.all([
      adminDb.doc(`garages/${garageId}/dashboard_summary/current`).set({
        dateId: targetDate,
        rebuiltAt,
        projectionVersion: 1,
        activeVehicleCount: actualCount,
        entriesToday: projection.count,
        exitsToday: projection.exitsCount,
        grossRevenue: projection.grossRevenue,
        refundTotal: projection.refundRevenue,
        netRevenue: projection.netRevenue
      }),
      adminDb.doc(`garages/${garageId}/maintained_summary/daily_${targetDate}`).set({
        garageId,
        dateId: targetDate,
        schemaVersion: MAINTAINED_SUMMARY_VERSION,
        todayEntries: projection.count,
        todayExits: projection.exitsCount,
        todayRevenue: projection.netRevenue,
        updatedAt: new Date()
      }, { merge: true }),
      adminDb.doc(`garages/${garageId}/maintained_summary/current`).set({
        garageId,
        schemaVersion: MAINTAINED_SUMMARY_VERSION,
        carsInside: actualCount,
        updatedAt: new Date()
      }, { merge: true })
    ]);

    return c.json({ success: true, data: { garageId, date: targetDate, projection, activeVehicleCount: actualCount } });
  } catch (err: any) {
    console.error('[Worker Garage] Error in rebuild-projections:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});
}
