/**
 * GET /api/admin/pending-queues — server-authoritative pending queue for the
 * admin Requests view + tab badge (Phase 1 fix, owner connected-audit
 * finding #1 + #2, 2026-12-05).
 *
 * WHY THIS EXISTS: the admin dashboard derived its pending-garage queue from
 * the paginated UI list (first 50 garages by __name__, load-more on demand).
 * Once the collection passed 50 docs, pending garages outside the loaded
 * pages silently vanished from the Requests queue AND the badge — the admin's
 * control room derived truth from a paginated UI list. This endpoint queries
 * the collections DIRECTLY by status, so the queue is complete regardless of
 * what the UI list has loaded.
 *
 * Returns BOTH pending queues in one call (one poll refreshes the badge):
 *   - pendingGarages: every garage doc with status == 'pending', newest
 *     first (requires the garages(status, createdAt) composite index), capped
 *     at 200 with an explicit garagesHasMore flag.
 *   - creditRequests: pending credit requests via the shared
 *     queryAdminCreditRequests helper (same shape as
 *     /api/admin/credit-requests, credits preview included), capped at 50
 *     with an explicit creditRequestsHasMore flag.
 */

import type { WorkerApp } from './cloudflareWorker';
import { adminDb } from './firebaseAdmin';
import { requireWorkerAuth } from './sessionInfrastructure';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { queryAdminCreditRequests } from './creditRequestRoutes';

// Caps are generous by design: a pending queue this deep means something is
// operationally wrong, and the hasMore flags say so loudly instead of
// silently truncating (the exact failure mode this endpoint replaces).
const PENDING_GARAGES_CAP = 200;
const PENDING_CREDIT_REQUESTS_CAP = 50;

export function registerAdminPendingQueues(app: WorkerApp): void {
  app.get('/api/admin/pending-queues', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    const garagesSnap = await adminDb
      .collection('garages')
      .where('status', '==', 'pending')
      .orderBy('createdAt', 'desc')
      .limit(PENDING_GARAGES_CAP + 1)
      .get();
    const garagesHasMore = garagesSnap.docs.length > PENDING_GARAGES_CAP;
    const garageDocs = garagesHasMore ? garagesSnap.docs.slice(0, PENDING_GARAGES_CAP) : garagesSnap.docs;
    const pendingGarages = garageDocs.map((docSnap: any) => ({ id: docSnap.id, ...(docSnap.data() || {}) }));

    const { requests: creditRequests, hasMore: creditRequestsHasMore } = await queryAdminCreditRequests(
      'pending',
      PENDING_CREDIT_REQUESTS_CAP,
    );

    return c.json({
      success: true,
      pendingGarages,
      garagesHasMore,
      creditRequests,
      creditRequestsHasMore,
    });
  }), 'PendingQueues'));
}
