/**
 * GET /api/garages/:id — single garage detail.
 *
 * Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { validateId } from '../validation';
import { garageDetailDoor } from '../db/readPort/garageReads';

export function registerGarageDetail(app: WorkerApp): void {
app.get('/api/garages/:id', requireWorkerAuth, withErrorHandler(async (c) => {
  const id = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, id)) {
    return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);
  }
  // Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const result = await garageDetailDoor(c.env.DB, id);
  if (!result) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
  return c.json({ success: true, ...result });
}, 'Garage'));
}
