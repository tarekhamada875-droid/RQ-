/**
 * GET /api/garages/:id/reports/today-stats and
 * GET /api/garages/:id/reports/monthly-revenue — BFF reads for the garage
 * reports view.
 *
 * PR J (2026-12-12, final pre-freeze cleanup): the day-counts and day-logs
 * routes were deleted along with the admin daily-report screen. The
 * today-stats and monthly-revenue routes stay — the garage reports view
 * uses them.
 *
 * Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { getCairoDateKey } from '../projections';
import { validateId } from '../validation';
import { monthlyRevenueDoor, todayStatsDoor } from '../db/readPort/garageReportReads';

export function registerGarageReportReads(app: WorkerApp): void {
app.get('/api/garages/:id/reports/today-stats', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);
  const today = getCairoDateKey(new Date());
  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({ success: true, data: await todayStatsDoor(c.env.DB, garageId, today) });
}, 'Garage'));

app.get('/api/garages/:id/reports/monthly-revenue', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const now = new Date();
  const thirtyDaysAgo = new Date(now);
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const thirtyDaysAgoKey = getCairoDateKey(thirtyDaysAgo);

  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({ success: true, data: await monthlyRevenueDoor(c.env.DB, garageId, thirtyDaysAgoKey) });
}, 'Garage'));
}
