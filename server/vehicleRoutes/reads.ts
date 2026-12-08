/**
 * Routes 5 & 6: GET /api/vehicles/inside and GET /api/vehicles/history.
 *
 * Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { withErrorHandler } from '../routes/combinators';
import { getCairoDateKey, getCairoDayBounds } from '../projections';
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

  // Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({ success: true, ...(await vehiclesInsideDoor(c.env.DB, garageId)) });
}, 'Vehicle'));

// Route 7: GET /api/vehicles/by-plate — BFF single-read plate lookup.
// The vehicle doc ID IS the normalized plate raw (the check-in route writes
// garages/{garageId}/vehicles/{plateRaw}), so this is exactly 1 D1 read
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

  // Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({ success: true, ...(await vehicleByPlateDoor(c.env.DB, garageId, plateRaw)) });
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

  // Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  return c.json({
    success: true,
    ...(await vehicleHistoryDoor(c.env.DB, garageId, dateRange.start.getTime(), dateRange.end.getTime(), limitQuery))
  });
}, 'Vehicle'));
}
