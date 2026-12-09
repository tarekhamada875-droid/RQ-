/**
 * income route handlers — the admin Income page.
 *
 * Firebase erasure PR 2 batch 10 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import type { WorkerApp } from './cloudflareWorker';
import { requireWorkerAuth } from './sessionInfrastructure';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { parseFirestorePageRequest } from './firestorePagination';
import { incomeHistoryDoor, incomeSummaryDoor } from './db/readPort/adminReads';

export function registerIncomeRoutes(app: WorkerApp): void {

app.get('/api/admin/income/summary', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
  // Firebase erasure PR 2 batch 10 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const payload = await incomeSummaryDoor(c.env.DB);
  return c.json({ success: true, data: payload });
}), 'Income'));

app.get('/api/admin/income/history', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
  const pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), 'income-history');

  // Firebase erasure PR 2 batch 10 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const cursor = pageRequest.cursor
    ? {
        occurredAt: pageRequest.cursor.orderValue instanceof Date
          ? pageRequest.cursor.orderValue.toISOString()
          : String(pageRequest.cursor.orderValue),
        id: pageRequest.cursor.documentId
      }
    : null;
  const payload = await incomeHistoryDoor(c.env.DB, pageRequest.pageSize, cursor, pageRequest.scope);
  return c.json({ success: true, data: payload });
}), 'Income'));

}
