/**
 * GET /api/garages/:id/reports/today-stats,
 * GET /api/garages/:id/reports/monthly-revenue,
 * GET /api/garages/:id/reports/day-counts, and
 * GET /api/garages/:id/reports/day-logs — BFF reads for the garage reports
 * view and the admin daily-report CSV modal. today-stats and monthly-revenue
 * serve the maintained daily_stats collection (the durable, never-TTL'd
 * aggregate the Worker writes at check-out/renewal); day-counts and day-logs
 * query activity_logs directly so the browser never touches Firestore.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canManageGarageScopedData as decideGarageScope } from '../domain/authorization';
import { getCairoDateKey, getCairoDayBounds } from '../projections';
import { buildFirestorePage, firestorePageStartAfter, parseFirestorePageRequest } from '../firestorePagination';
import { validateId } from '../validation';
import { resolveDataBackend } from '../dataBackend';
import { dayCountsDoor, dayLogsDoor, monthlyRevenueDoor, todayStatsDoor } from '../db/readPort/garageReportReads';

const DAY_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_COUNTS_MAX_DAYS = 31;
const DAILY_REPORT_LOG_LIMIT = 200;

function mapActivityLogDocs(docs: Array<{ id: string; data: () => Record<string, unknown> | undefined }>): Array<Record<string, unknown>> {
  return docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
}

export function registerGarageReportReads(app: WorkerApp): void {
app.get('/api/garages/:id/reports/today-stats', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);
  const today = getCairoDateKey(new Date());
  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    return c.json({ success: true, data: await todayStatsDoor(c.env.DB, garageId, today) });
  }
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

  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    return c.json({ success: true, data: await monthlyRevenueDoor(c.env.DB, garageId, thirtyDaysAgoKey) });
  }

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

app.get('/api/garages/:id/reports/day-counts', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const daysParam = (c.req.query('days') || '').trim();
  if (!daysParam) return c.json({ success: false, error: 'DAYS_REQUIRED' }, 400);
  const dateIds: string[] = Array.from(new Set<string>(daysParam.split(',').map((value: string) => value.trim()).filter(Boolean)));
  if (dateIds.length === 0 || dateIds.length > DAY_COUNTS_MAX_DAYS) return c.json({ success: false, error: 'INVALID_DAYS' }, 400);
  if (dateIds.some((dateId) => !DAY_ID_PATTERN.test(dateId))) return c.json({ success: false, error: 'INVALID_DAYS' }, 400);

  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    return c.json({ success: true, data: await dayCountsDoor(c.env.DB, garageId, dateIds) });
  }

  const entries = await Promise.all(dateIds.map(async (dateId) => {
    const { start, end } = getCairoDayBounds(dateId);
    const snap = await adminDb.collection('activity_logs')
      .where('garageId', '==', garageId)
      .where('timestamp', '>=', start)
      .where('timestamp', '<', end)
      .count()
      .get();
    return [dateId, Number(snap.data().count ?? 0)] as const;
  }));
  const counts: Record<string, number> = {};
  for (const [dateId, count] of entries) counts[dateId] = count;

  return c.json({ success: true, data: { garageId, counts } });
}, 'Garage'));

app.get('/api/garages/:id/reports/day-logs', requireWorkerAuth, withErrorHandler(async (c) => {
  const garageId = validateId(c.req.param('id'), 'garageId', true);
  const user = c.get('user');
  if (!decideGarageScope(user, garageId)) return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);

  const dateId = (c.req.query('dateId') || '').trim();
  if (!DAY_ID_PATTERN.test(dateId)) return c.json({ success: false, error: 'INVALID_DATE_ID' }, 400);
  const mode = c.req.query('mode') === 'all' ? 'all' : 'latest';

  if (resolveDataBackend(c.env) === 'd1') {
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
  }

  const { start, end } = getCairoDayBounds(dateId);
  const collection = adminDb.collection('activity_logs');
  const scoped = collection
    .where('garageId', '==', garageId)
    .where('timestamp', '>=', start)
    .where('timestamp', '<', end);

  if (mode === 'latest') {
    const snap = await scoped.orderBy('timestamp', 'desc').limit(DAILY_REPORT_LOG_LIMIT).get();
    return c.json({
      success: true,
      data: { garageId, dateId, logs: mapActivityLogDocs(snap.docs), nextCursor: null, hasMore: false },
    });
  }

  const pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), 'garage-day-logs');
  const base = scoped.orderBy('timestamp', 'desc').orderBy('__name__', 'desc');
  const query = firestorePageStartAfter(base, collection, pageRequest.cursor, 'timestamp');
  const snapshot = await query.limit(pageRequest.pageSize + 1).get();
  const page = buildFirestorePage(snapshot.docs, pageRequest, 'timestamp');
  return c.json({
    success: true,
    data: {
      garageId,
      dateId,
      logs: mapActivityLogDocs(page.documents),
      nextCursor: page.nextCursor ?? null,
      hasMore: page.hasMore,
    },
  });
}, 'Garage'));
}
