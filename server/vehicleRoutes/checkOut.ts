/**
 * Route 2: POST /api/vehicles/check-out.
 *
 * Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateIdempotencyKey } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { createRequestFingerprint } from '../idempotencyKeys';
import { authorizeVehicleGarageScope } from '../domain/authorization';
import { checkOutVehicleDoor } from '../db/writePort/vehicleWrites';
import { buildCheckOutLiveEvent, scheduleGarageLiveNotify } from '../workerLiveRoom';

// Owner decision 2026-12-05: resolveManualPriceOverride moved to
// server/domain/vehicleCheckOut.ts so the D1 path uses one implementation —
// re-exported here for the existing import sites.
export { resolveManualPriceOverride } from '../domain/vehicleCheckOut';

export function registerVehicleCheckOut(app: WorkerApp): void {
// Route 2: POST /api/vehicles/check-out
app.post('/api/vehicles/check-out', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { garageId: bodyGarageId, vehicleId } = body;
    const scope = authorizeVehicleGarageScope(user, bodyGarageId);
    if (scope.allowed === false) {
      if (scope.reason === 'garage_id_missing') {
        return c.json({ success: false, error: 'FORBIDDEN: Garage ID missing in session' }, 403);
      }
      if (scope.reason === 'garage_scope_mismatch') {
        return c.json({ success: false, error: 'GARAGE_SCOPE_MISMATCH' }, 403);
      }
      return c.json({ success: false, error: 'FORBIDDEN: Role not authorized for vehicle operations' }, 403);
    }
    const garageId = scope.garageId as string;

    if (!garageId || !vehicleId) {
      return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
    }
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const requestFingerprint = createRequestFingerprint({ garageId, vehicleId });

    // Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await checkOutVehicleDoor(c.env.DB, {
      garageId,
      vehicleId,
      priceOverride: body.priceOverride,
      actorUid: user?.uid || 'system',
      actorRole: user?.role || 'system',
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') {
      return c.json({ success: true, data: outcome.cachedResult || { cost: 0 } });
    }
    if (outcome.status === 'reuse-error') throw new Error('IDEMPOTENCY_KEY_REUSE');
    if (outcome.status === 'rejected') throw new Error(outcome.error);
    scheduleGarageLiveNotify(c, garageId, buildCheckOutLiveEvent(garageId, outcome.resultData));
    return c.json({ success: true, data: outcome.resultData });
  } catch (err: any) {
    console.error('[Worker] Check-out error:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});
}
