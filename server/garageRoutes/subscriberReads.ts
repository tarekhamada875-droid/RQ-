/**
 * GET /api/garages/:id/subscribers, /api/garages/:id/subscribers/by-plate, and
 * GET /api/garages/:id/credit-grant-logs/latest — BFF reads replacing the
 * browser's direct Firestore subscriber listeners and activity-log lookups.
 *
 * Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { parseFirestorePageRequest } from '../firestorePagination';
import { validateId } from '../validation';
import { creditGrantLogsLatestDoor, subscriberByPlateDoor, subscribersPageDoor } from '../db/readPort/garageSubscriberReads';

export function registerGarageSubscriberReads(app: WorkerApp): void {
app.get('/api/garages/:id/subscribers', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), 'garage-subscribers');

  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const cursor = pageRequest.cursor
    ? {
        createdAt: pageRequest.cursor.orderValue instanceof Date
          ? pageRequest.cursor.orderValue.getTime()
          : Number(pageRequest.cursor.orderValue),
        id: pageRequest.cursor.documentId
      }
    : null;
  const payload = await subscribersPageDoor(c.env.DB, garageId, pageRequest.pageSize, cursor, pageRequest.scope);
  return c.json({ success: true, data: payload });
}, 'Garage'));

app.get('/api/garages/:id/subscribers/by-plate', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const rawPlate = (c.req.query('plate') || '').trim();
  if (!rawPlate) return c.json({ success: false, error: 'PLATE_REQUIRED' }, 400);

  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({ success: true, data: await subscriberByPlateDoor(c.env.DB, garageId, rawPlate) });
}, 'Garage'));

app.get('/api/garages/:id/credit-grant-logs/latest', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({ success: true, data: await creditGrantLogsLatestDoor(c.env.DB, garageId) });
}, 'Garage'));
}
