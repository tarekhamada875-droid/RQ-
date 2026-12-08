/**
 * GET /api/admin/pending-queues — server-authoritative pending queue for the
 * admin Requests view + tab badge.
 *
 * Firebase erasure PR 2 batch 10 (2026-12-08): the Firestore-only
 * implementation was replaced with D1 queries. The old code had NO D1
 * path — the endpoint was broken on production (DATA_BACKEND=d1). Also
 * fixed the broken import of queryAdminCreditRequests (deleted in batch 8)
 * by using queryAdminCreditRequestsD1 directly.
 */

import type { WorkerApp } from './cloudflareWorker';
import { requireWorkerAuth } from './sessionInfrastructure';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { queryAdminCreditRequestsD1 } from './db/writePort/creditRequestWrites';
import { listAllRows } from './db/repos/rows';

const PENDING_GARAGES_CAP = 200;
const PENDING_CREDIT_REQUESTS_CAP = 50;

export function registerAdminPendingQueues(app: WorkerApp): void {
  app.get('/api/admin/pending-queues', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    // Firebase erasure PR 2 batch 10 (2026-12-08): D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const d1 = c.env.DB;

    // Pending garages: query the garages table directly by status.
    const garageRows = await listAllRows(d1, 'SELECT * FROM garages WHERE status = ? ORDER BY createdAt DESC LIMIT ?', 'pending', PENDING_GARAGES_CAP + 1);
    const garagesHasMore = garageRows.length > PENDING_GARAGES_CAP;
    const garagePage = garagesHasMore ? garageRows.slice(0, PENDING_GARAGES_CAP) : garageRows;
    // Normalize epoch-ms createdAt to ISO for the client.
    const pendingGarages = garagePage.map((row: any) => ({
      ...row,
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null
    }));

    // Pending credit requests via the D1 door.
    const { requests: creditRequests, hasMore: creditRequestsHasMore } = await queryAdminCreditRequestsD1(d1, 'pending', PENDING_CREDIT_REQUESTS_CAP);

    return c.json({
      success: true,
      pendingGarages,
      garagesHasMore,
      creditRequests,
      creditRequestsHasMore,
    });
  }), 'PendingQueues'));
}
