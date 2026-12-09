/**
 * GET /api/garages/:id/reports/today-stats,
 * GET /api/garages/:id/reports/monthly-revenue,
 * GET /api/garages/:id/reports/day-counts, and
 * GET /api/garages/:id/reports/day-logs — BFF reads for the garage reports
 * view and the admin daily-report CSV modal.
 *
 * Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { getCairoDateKey } from '../projections';
import { parseFirestorePageRequest } from '../firestorePagination';
import { validateId } from '../validation';
import { dayCountsDoor, dayLogsDoor, monthlyRevenueDoor, todayStatsDoor } from '../db/readPort/garageReportReads';

const DAY_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_COUNTS_MAX_DAYS = 31;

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

app.get('/api/garages/:id/reports/day-counts', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const daysParam = (c.req.query('days') || '').trim();
  if (!daysParam) return c.json({ success: false, error: 'DAYS_REQUIRED' }, 400);
  const dateIds: string[] = Array.from(new Set<string>(daysParam.split(',').map((value: string) => value.trim()).filter(Boolean)));
  if (dateIds.length === 0 || dateIds.length > DAY_COUNTS_MAX_DAYS) return c.json({ success: false, error: 'INVALID_DAYS' }, 400);
  if (dateIds.some((dateId) => !DAY_ID_PATTERN.test(dateId))) return c.json({ success: false, error: 'INVALID_DAYS' }, 400);

  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({ success: true, data: await dayCountsDoor(c.env.DB, garageId, dateIds) });
}, 'Garage'));

app.get('/api/garages/:id/reports/day-logs', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const dateId = (c.req.query('dateId') || '').trim();
  if (!DAY_ID_PATTERN.test(dateId)) return c.json({ success: false, error: 'INVALID_DATE_ID' }, 400);
  const mode = c.req.query('mode') === 'all' ? 'all' : 'latest';

  // Firebase erasure PR 2 batch 5 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const pageRequest = mode === 'all'
    ? parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), 'garage-day-logs')
    : null;
  const cursor = pageRequest?.cursor
    ? {
        timestamp: pageRequest.cursor.orderValue instanceof Date
          ? pageRequest.cursor.orderValue.getTime()
          : Number(pageRequest.cursor.orderValue),
        id: pageRequest.cursor.documentId
      }
    : null;
  const payload = await dayLogsDoor(
    c.env.DB,
    garageId,
    dateId,
    mode,
    pageRequest?.pageSize ?? 200,
    cursor,
    'garage-day-logs'
  );
  return c.json({ success: true, data: payload });
}, 'Garage'));
}
