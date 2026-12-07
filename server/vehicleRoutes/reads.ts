/**
 * Routes 5 & 6: GET /api/vehicles/inside and GET /api/vehicles/history.
 *
 * Bodies moved verbatim from server/vehicleRoutes.ts (audit Phase 3 file
 * split, 2026-11-19) — no logic changes.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { withErrorHandler } from '../routes/combinators';
import { safeDateMillis } from '../workerReadHelpers';
import { getCairoDateKey, getCairoDayBounds } from '../projections';
import { resolveDataBackend } from '../dataBackend';
import { vehicleByPlateDoor, vehicleHistoryDoor, vehiclesInsideDoor } from '../db/readPort/vehicleReads';

export function registerVehicleReads(app: WorkerApp): void {
// Route 5: GET /api/vehicles/inside
app.get('/api/vehicles/inside', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  const garageId = c.req.query('garageId') || user?.garageId || (user?.role === 'garage' ? user?.entityId : null);

  if (!garageId) {
    return c.json({ success: false, error: 'GARAGE_ID_REQUIRED' }, 400);
  }
  const isAdmin = user?.role === 'admin';
  const isGarageScoped = user?.role === 'garage' && (user?.garageId === garageId || user?.entityId === garageId);

  if (!isAdmin && !isGarageScoped) {
    return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);
  }

  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    return c.json({ success: true, ...(await vehiclesInsideDoor(c.env.DB, garageId)) });
  }

  const snap = await adminDb.collection(`garages/${garageId}/vehicles`)
    .where('status', '==', 'inside')
    // Audit fix (2026-11-21): unbounded read — fetched and sorted every
    // inside-vehicle document on every call, getting slower and pricier
    // every year. Newest 1000 is far beyond any realistic simultaneous
    // occupancy; ordered so the cap drops the OLDEST entries, never the
    // freshest.
    .orderBy('entryTime', 'desc')
    .limit(1000)
    .get();

  const vehicles = snap.docs
    .map((doc: any) => ({ id: doc.id, ...doc.data() }))
    .sort((a: any, b: any) => safeDateMillis(b.entryTime) - safeDateMillis(a.entryTime));

  return c.json({
    success: true,
    vehicles,
    count: vehicles.length,
    truncated: snap.size >= 1000
  });
}, 'Vehicle'));

// Route 7: GET /api/vehicles/by-plate — BFF single-read plate lookup.
// The vehicle doc ID IS the normalized plate raw (the check-in route writes
// garages/{garageId}/vehicles/{plateRaw}), so this is exactly 1 Firestore read
// with no query and no index. Answers 200 with vehicle:null when the plate has
// never been registered in this garage — the caller treats that as "not inside".
app.get('/api/vehicles/by-plate', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  const garageId = c.req.query('garageId') || user?.garageId || (user?.role === 'garage' ? user?.entityId : null);
  const plateRaw = (c.req.query('plate') || '').trim();

  if (!garageId) {
    return c.json({ success: false, error: 'GARAGE_ID_REQUIRED' }, 400);
  }
  if (!plateRaw) {
    return c.json({ success: false, error: 'PLATE_REQUIRED' }, 400);
  }
  const isAdmin = user?.role === 'admin';
  const isGarageScoped = user?.role === 'garage' && (user?.garageId === garageId || user?.entityId === garageId);

  if (!isAdmin && !isGarageScoped) {
    return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);
  }

  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    return c.json({ success: true, ...(await vehicleByPlateDoor(c.env.DB, garageId, plateRaw)) });
  }

  const snap = await adminDb.doc(`garages/${garageId}/vehicles/${plateRaw}`).get();
  const vehicle = snap.exists ? { id: snap.id, ...snap.data() } : null;
  return c.json({ success: true, vehicle });
}, 'Vehicle'));

// Route 6: GET /api/vehicles/history
app.get('/api/vehicles/history', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  const garageId = c.req.query('garageId') || user?.garageId || (user?.role === 'garage' ? user?.entityId : null);

  if (!garageId) {
    return c.json({ success: false, error: 'GARAGE_ID_REQUIRED' }, 400);
  }
  const isAdmin = user?.role === 'admin';
  const isGarageScoped = user?.role === 'garage' && (user?.garageId === garageId || user?.entityId === garageId);

  if (!isAdmin && !isGarageScoped) {
    return c.json({ success: false, error: 'FORBIDDEN: Garage scope required' }, 403);
  }

  const dateQuery = c.req.query('date') || getCairoDateKey(new Date());
  let dateRange: { start: Date; end: Date };
  try {
    dateRange = getCairoDayBounds(dateQuery);
  } catch {
    return c.json({ success: false, error: 'INVALID_DATE' }, 400);
  }
  const limitQuery = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 50));

  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    return c.json({
      success: true,
      ...(await vehicleHistoryDoor(c.env.DB, garageId, dateRange.start.getTime(), dateRange.end.getTime(), limitQuery))
    });
  }

  const snap = await adminDb.collection('activity_logs')
    .where('garageId', '==', garageId)
    .where('timestamp', '>=', dateRange.start)
    .where('timestamp', '<', dateRange.end)
    .orderBy('timestamp', 'desc')
    .limit(limitQuery)
    .get();

  const logs = snap.docs.map((doc: any) => ({ id: doc.id, ...doc.data() }));

  return c.json({
    success: true,
    logs,
    count: logs.length
  });
}, 'Vehicle'));
}
