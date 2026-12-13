/**
 * Admin events-retention routes — observability and archival export for the
 * `events` money-note ledger (owner decision D5: the surviving rows are part
 * of the books, so nothing here deletes; deletion of any retained scope stays
 * behind the documented-and-confirmed destructive-data procedure).
 *
 *   GET /api/admin/events/retention — one-shot size + age summary
 *   GET /api/admin/events/export    — oldest-first paged archival export
 */
import type { WorkerApp } from './cloudflareWorker';
import { requireWorkerAuth } from './sessionInfrastructure';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { parseFirestorePageRequest } from './firestorePagination';
import { eventsExportDoor, eventsRetentionDoor } from './db/readPort/adminReads';

export function registerAdminEventsRoutes(app: WorkerApp): void {

app.get('/api/admin/events/retention', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const payload = await eventsRetentionDoor(c.env.DB);
  return c.json({ success: true, data: payload });
}), 'Events'));

app.get('/api/admin/events/export', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
  const pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), 'admin-events-export');
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const cursor = pageRequest.cursor
    ? {
        createdAt: Number(pageRequest.cursor.orderValue),
        id: pageRequest.cursor.documentId
      }
    : null;
  const payload = await eventsExportDoor(c.env.DB, pageRequest.pageSize, cursor, pageRequest.scope);
  return c.json({ success: true, data: payload });
}), 'Events'));

}
