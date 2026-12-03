/**
 * GET /api/garages/:id/reports/today-stats and
 * GET /api/garages/:id/reports/monthly-revenue — BFF reads for the garage
 * reports view, served from the maintained daily_stats collection (the
 * durable, never-TTL'd aggregate the Worker writes at check-out/renewal).
 *
 * These replace the browser's direct Firestore reads (one doc + one 30-day
 * query). Same numbers, one authority path: the Worker.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { getCairoDateKey } from '../projections';
import { validateId } from '../validation';

export function registerGarageReportReads(app: WorkerApp): void {
app.get('/api/garages/:id/reports/today-stats', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);
  const today = getCairoDateKey(new Date());
  const snap = await adminDb.doc(`garages/${garageId}/daily_stats/${today}`).get();
  // No doc today means no activity today — the caller renders zeros honestly.
  const stats = snap.exists ? (snap.data() || {}) : null;
  return c.json({ success: true, data: { garageId, dateId: today, stats } });
}, 'Garage'));

app.get('/api/garages/:id/reports/monthly-revenue', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const now = new Date();
  const thirtyDaysAgo = new Date(now);
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const thirtyDaysAgoKey = getCairoDateKey(thirtyDaysAgo);

  const snap = await adminDb.collection(`garages/${garageId}/daily_stats`)
    .where('dateId', '>=', thirtyDaysAgoKey)
    .orderBy('dateId', 'desc')
    .get();

  let totalRevenue = 0;
  let daysWithData = 0;
  for (const doc of snap.docs) {
    const data = doc.data() || {};
    const revenue = Number(data.revenue || 0);
    if (revenue > 0 || Number(data.count || 0) > 0) daysWithData += 1;
    totalRevenue += revenue;
  }

  return c.json({ success: true, data: { garageId, totalRevenue, daysWithData } });
}, 'Garage'));
}
