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
import { requireWorkerAuth } from './sessionInfrastructure';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { queryAdminCreditRequestsD1 } from './db/writePort/creditRequestWrites';

// Caps are generous by design: a pending queue this deep means something is
// operationally wrong, and the hasMore flags say so loudly instead of
// silently truncating (the exact failure mode this endpoint replaces).
const PENDING_GARAGES_CAP = 200;
const PENDING_CREDIT_REQUESTS_CAP = 50;

export function registerAdminPendingQueues(app: WorkerApp): void {
  app.get('/api/admin/pending-queues', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const garagesResult = await c.env.DB.prepare(
      'SELECT id, name, status, createdAt FROM garages WHERE status = ? ORDER BY createdAt DESC LIMIT ?'
    ).bind('pending', PENDING_GARAGES_CAP + 1).all();
    const garageRows = (garagesResult.results || []) as Array<Record<string, unknown>>;
    const garagesHasMore = garageRows.length > PENDING_GARAGES_CAP;
    const pageRows = garagesHasMore ? garageRows.slice(0, PENDING_GARAGES_CAP) : garageRows;
    const pendingGarages = pageRows.map((row) => ({
      id: String(row.id),
      name: row.name ? String(row.name) : '',
      status: row.status ? String(row.status) : 'pending',
      createdAt: row.createdAt === null || row.createdAt === undefined ? null : Number(row.createdAt),
    }));

    const { requests: creditRequests, hasMore: creditRequestsHasMore } = await queryAdminCreditRequestsD1(
      c.env.DB,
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
