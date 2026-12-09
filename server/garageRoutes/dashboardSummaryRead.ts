/**
 * GET /api/garages/:id/dashboard-summary — served from the maintained
 * daily summary (single source of truth; PR C wiring audit).
 *
 * Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { getCairoDateKey } from '../projections';
import { validateId } from '../validation';
import { dashboardSummaryDoor } from '../db/readPort/garageReads';

export function registerGarageDashboardSummaryRead(app: WorkerApp): void {
app.get('/api/garages/:id/dashboard-summary', requireWorkerAuth, withErrorHandler(async (c) => {
  const startedAt = Date.now();
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage summary scope required' }, 403);
  const today = getCairoDateKey(new Date());

  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const result = await dashboardSummaryDoor(c.env.DB, garageId, today);
  if (!result.ok) return c.json({ success: false, error: result.error }, result.status as any);
  c.header('Server-Timing', `dashboard-summary;dur=${Date.now() - startedAt}`);
  c.header('X-Summary-Source', 'maintained_daily_summary');
  return c.json({ success: true, data: result.payload });
}, 'Garage'));
}
