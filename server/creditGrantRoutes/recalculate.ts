/**
 * Garage maintenance route — POST /api/garages/recalculate-cars-inside
 * (the A3 healer: recount inside vehicles and heal both counter copies).
 * Split from creditGrantRoutes.ts (F1, pure move).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canRunGarageMaintenance, canMutateGarageOwnedData } from '../domain/authorization';
import { withErrorHandler } from '../routes/combinators';
import { MAINTAINED_SUMMARY_VERSION } from '../workerMaintenance';

export function registerRecalculateRoutes(app: WorkerApp): void {
  app.post('/api/garages/recalculate-cars-inside', requireWorkerAuth, withErrorHandler(async (c) => {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { garageId } = body;
    if (!garageId || !adminDb) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);

    if (!canRunGarageMaintenance(user, 'recalculate-cars-inside')) {
      return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
    }

    // A4 (2026-11-30): the recalc writes the garage doc and recreates
    // maintained_summary/current — a recalc during an in-progress deletion
    // would recreate the summary after cleanup has swept it. The existence
    // read also turns the missing-garage case into a proper 404 instead of
    // an update() 500.
    const recalcGarageRef = adminDb.collection('garages').doc(garageId);
    const recalcGarageSnap = await recalcGarageRef.get();
    if (!recalcGarageSnap.exists) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
    if (!canMutateGarageOwnedData(recalcGarageSnap.data() || {})) {
      return c.json({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' }, 409);
    }

    // Audit N13 (Phase 4, 2026-11-06): paginate the inside-vehicles query.
    // Previously this did .where('status','==','inside').get() with no
    // limit, returning ALL inside vehicles in memory. For 1k+ inside
    // vehicles, this would OOM the Worker (128MB cap). Now pages through
    // in chunks of 450 using startAfter cursor and counts docs.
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

    await adminDb.collection('garages').doc(garageId).update({ carsInside: actualCount });
    // Wiring audit: the garage doc and the maintained summary are two
    // copies of the same counter, and the admin list / dashboard views prefer
    // the maintained copy — fixing only the garage doc made this correction
    // invisible where the admin actually looks. Both copies are healed now.
    await adminDb.doc(`garages/${garageId}/maintained_summary/current`).set({
      garageId,
      schemaVersion: MAINTAINED_SUMMARY_VERSION,
      carsInside: actualCount,
      updatedAt: new Date()
    }, { merge: true });
    return c.json({ success: true, count: actualCount });
  }, 'CreditGrant'));
}
