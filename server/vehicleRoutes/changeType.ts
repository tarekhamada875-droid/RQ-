/**
 * POST /api/vehicles/change-type — parked item #2 (owner "go do all what is
 * parked", 2026-12-06): the entry type (ساعة / مبيت) used to be frozen at
 * check-in, and since Delete-Anytime the only correction was delete +
 * re-enter — which RESET the entry time and let a customer underpay. This
 * route lets the ENTRANT switch an inside car's type while PRESERVING the
 * original entry time, so the bill is computed from the true stay.
 *
 * Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateIdempotencyKey, normalizePlateRaw } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { createRequestFingerprint } from '../idempotency';
import { changeVehicleTypeDoor } from '../db/writePort/vehicleWrites';

const VEHICLE_TYPE_CHANGE_IDEMPOTENCY_SCOPE = '/api/vehicles/change-type';
const SUPPORTED_VEHICLE_TYPES = new Set(['hourly', 'overnight']);

export function registerVehicleChangeType(app: WorkerApp): void {
// Route 5: POST /api/vehicles/change-type
app.post('/api/vehicles/change-type', requireWorkerAuth, async (c: any) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { garageId: bodyGarageId, vehicleId, type } = body;
    const callerRole = user?.role;
    let garageId = '';

    if (callerRole === 'garage') {
      if (!user?.garageId) {
        return c.json({ success: false, error: 'FORBIDDEN: Garage ID missing in session' }, 403);
      }
      if (bodyGarageId && bodyGarageId !== user.garageId) {
        return c.json({ success: false, error: 'GARAGE_SCOPE_MISMATCH' }, 403);
      }
      garageId = user.garageId;
    } else if (callerRole === 'admin') {
      garageId = bodyGarageId;
    } else {
      return c.json({ success: false, error: 'FORBIDDEN: Role not authorized for vehicle operations' }, 403);
    }

    if (!garageId || !vehicleId) {
      return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
    }
    if (typeof type !== 'string' || !SUPPORTED_VEHICLE_TYPES.has(type)) {
      return c.json({ success: false, error: 'INVALID_VEHICLE_TYPE' }, 400);
    }

    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const canonicalVehicleId = normalizePlateRaw(vehicleId) || vehicleId;
    const requestFingerprint = createRequestFingerprint({
      garageId,
      vehicleId: canonicalVehicleId,
      operation: 'change-type',
      type
    });

    // Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await changeVehicleTypeDoor(c.env.DB, {
      garageId,
      vehicleId,
      type,
      actorUid: user?.uid || 'system',
      actorRole: callerRole || 'system',
      actorEntityId: user?.entityId || null,
      staffName: user?.displayName || null,
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') return c.json({ success: true });
    if (outcome.status === 'reuse-error') throw new Error('IDEMPOTENCY_KEY_REUSE');
    if (outcome.status === 'rejected') throw new Error(outcome.error);
    return c.json({ success: true });
  } catch (err: any) {
    console.error('[Worker] Change-type error:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    const errorResponse = { success: false, error: message };
    return c.json(
      err?.message === 'IDEMPOTENCY_KEY_REUSE'
        ? { ...errorResponse, code: 'IDEMPOTENCY_KEY_REUSE' }
        : errorResponse,
      statusCode as any
    );
  }
});
}
