/**
 * GET /api/garages/:id/subscribers, /api/garages/:id/subscribers/by-plate, and
 * GET /api/garages/:id/credit-grant-logs/latest — BFF reads replacing the
 * browser's direct Firestore subscriber listeners and activity-log lookups.
 *
 * Pagination reuses the shared firestorePagination cursor helpers (same
 * contract as /api/admin/income/history): opaque cursor token, createdAt desc
 * with a __name__ tiebreaker so equal timestamps paginate stably.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { buildFirestorePage, firestorePageStartAfter, parseFirestorePageRequest } from '../firestorePagination';
import { validateId } from '../validation';

export function registerGarageSubscriberReads(app: WorkerApp): void {
app.get('/api/garages/:id/subscribers', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), 'garage-subscribers');
  const collection = adminDb.collection(`garages/${garageId}/subscribers`);
  const base = collection.orderBy('createdAt', 'desc').orderBy('__name__', 'desc');
  const query = firestorePageStartAfter(base, collection, pageRequest.cursor, 'createdAt');
  const snapshot = await query.limit(pageRequest.pageSize + 1).get();
  const page = buildFirestorePage(snapshot.docs, pageRequest, 'createdAt');
  const subscribers = page.documents.map((doc: any) => ({ id: doc.id, ...(doc.data() || {}) }));

  return c.json({
    success: true,
    data: {
      garageId,
      subscribers,
      nextCursor: page.nextCursor ?? null,
      hasMore: page.hasMore,
    },
  });
}, 'Garage'));

app.get('/api/garages/:id/subscribers/by-plate', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const rawPlate = (c.req.query('plate') || '').trim();
  if (!rawPlate) return c.json({ success: false, error: 'PLATE_REQUIRED' }, 400);

  const snap = await adminDb.collection(`garages/${garageId}/subscribers`)
    .where('plateNumberRaw', '==', rawPlate)
    .limit(1)
    .get();
  const doc = snap.docs[0];
  const subscriber = doc ? { id: doc.id, ...(doc.data() || {}) } : null;
  return c.json({ success: true, data: { garageId, subscriber } });
}, 'Garage'));

app.get('/api/garages/:id/credit-grant-logs/latest', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const snap = await adminDb.collection('activity_logs')
    .where('garageId', '==', garageId)
    .where('actionType', '==', 'credit_grant')
    .orderBy('timestamp', 'desc')
    .limit(1)
    .get();
  const doc = snap.docs[0];
  const log = doc ? { id: doc.id, ...(doc.data() || {}) } : null;
  return c.json({ success: true, data: { garageId, log } });
}, 'Garage'));
}
