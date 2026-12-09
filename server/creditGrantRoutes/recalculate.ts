/**
 * Garage maintenance route — POST /api/garages/recalculate-cars-inside
 * (the A3 healer: recount inside vehicles and heal both counter copies).
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */
import type { WorkerApp } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canRunGarageMaintenance, canMutateGarageOwnedData } from '../domain/authorization';
import { withErrorHandler } from '../routes/combinators';
import { MAINTAINED_SUMMARY_VERSION } from '../workerMaintenance';
import { getGarageDoc, updateGarageFields } from '../db/repos/garages';

export function registerRecalculateRoutes(app: WorkerApp): void {
  app.post('/api/garages/recalculate-cars-inside', requireWorkerAuth, withErrorHandler(async (c) => {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { garageId } = body;
    if (!garageId) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);

    if (!canRunGarageMaintenance(user, 'recalculate-cars-inside')) {
      return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
    }

    // Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    const d1 = c.env.DB;
    if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const garage = await getGarageDoc(d1, garageId);
    if (!garage) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
    if (!canMutateGarageOwnedData({ isDeleting: garage.isDeleting })) {
      return c.json({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' }, 409);
    }
    const countRow = await d1
      .prepare("SELECT COUNT(*) AS n FROM vehicles WHERE garageId = ? AND status = 'inside'")
      .bind(garageId)
      .first();
    const actualCount = Number((countRow as any)?.n ?? 0);
    await updateGarageFields(d1, garageId, { carsInside: actualCount });
    await d1
      .prepare(
        `INSERT INTO maintained_summary (garageId, docId, schemaVersion, garageIdValue, carsInside, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (garageId, docId) DO UPDATE SET
           schemaVersion = excluded.schemaVersion,
           carsInside = excluded.carsInside,
           updatedAt = excluded.updatedAt`
      )
      .bind(garageId, 'current', MAINTAINED_SUMMARY_VERSION, garageId, actualCount, Date.now())
      .run();
    return c.json({ success: true, count: actualCount });
  }, 'CreditGrant'));
}
