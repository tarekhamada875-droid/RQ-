/**
 * Route 1: POST /api/vehicles/check-in.
 *
 * Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { checkInVehicleDoor } from '../db/writePort/vehicleWrites';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateIdempotencyKey, validatePlate } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { createRequestFingerprint } from '../idempotencyKeys';
import { createOperationId } from '../deltaProjection';
import { authorizeVehicleGarageScope } from '../domain/authorization';
import { safeDateMillis } from '../workerReadHelpers';
import { getCairoDateKey } from '../projections';
import { buildCheckInLiveEvent, scheduleGarageLiveNotify } from '../workerLiveRoom';

const SUPPORTED_VEHICLE_TYPES = new Set(['hourly', 'overnight']);

/**
 * 409-learn (owner DevTools find 2026-12-01): shape the ALREADY_INSIDE
 * conflict vehicle for the client's instant-lookup echo. Only the fields
 * the echo needs — no actor identities (staffId / enteredBy*) travel on
 * an error path. entryTime is normalized to ISO so the checkout modal's
 * live-cost display parses it exactly like a success-response vehicle.
 */
function serializeConflictVehicle(data: Record<string, any>): Record<string, unknown> {
  const entryMs = safeDateMillis(data.entryTime);
  return {
    id: data.id ?? data.plateNumberRaw,
    plateNumber: data.plateNumber ?? data.plate,
    plateNumberRaw: data.plateNumberRaw ?? data.id,
    type: data.type === 'overnight' ? 'overnight' : 'hourly',
    status: 'inside',
    entryTime: entryMs ? new Date(entryMs).toISOString() : new Date().toISOString(),
    isSubscriber: Boolean(data.isSubscriber),
  };
}

export function registerVehicleCheckIn(app: WorkerApp): void {
// Route 1: POST /api/vehicles/check-in
app.post('/api/vehicles/check-in', requireWorkerAuth, async (c) => {
  const requestStartedAt = Date.now();
  // 409-learn: captured from the transaction's already-read vehicle doc
  // when the decision is VEHICLE_ALREADY_INSIDE — attached to the 409
  // body in the catch below. Declared at function scope because the
  // catch block is a SIBLING scope of the try block. Zero extra reads.
  let conflictVehicle: Record<string, any> | null = null;
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { garageId: bodyGarageId, plateNumber: rawPlateNumber, plateRaw: rawPlateRaw } = body;
    const vehicleType = body.type === undefined ? 'hourly' : body.type;
    if (typeof vehicleType !== 'string' || !SUPPORTED_VEHICLE_TYPES.has(vehicleType)) {
      return c.json({ success: false, error: 'INVALID_VEHICLE_TYPE' }, 400);
    }
    const normalizedPlate = validatePlate(rawPlateNumber || rawPlateRaw);
    const plateNumber = normalizedPlate.plateNumber;
    const plateRaw = normalizedPlate.plateRaw;
    const callerRole = user?.role;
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

    if (!garageId || !plateNumber || !plateRaw) {
      return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
    }
    const entrantEntityId = user?.entityId;
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));

    const today = getCairoDateKey(new Date());
    const requestFingerprint = createRequestFingerprint({ garageId, plateNumber, plateRaw, type: vehicleType });
    const operationId = createOperationId(garageId, idempotencyKey || undefined);
    const resolvedStaffName = user?.displayName || (callerRole === 'admin' ? 'مدير النظام' : (callerRole === 'garage' ? 'مدير الجراج' : 'مستخدم'));

    // Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await checkInVehicleDoor(c.env.DB, {
      garageId,
      plateNumber,
      plateRaw,
      vehicleType,
      actorUid: user?.uid || 'system',
      actorRole: callerRole || 'system',
      actorEntityId: entrantEntityId || null,
      staffName: resolvedStaffName,
      today,
      operationId,
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') {
      const durationMs = Date.now() - requestStartedAt;
      c.header('Server-Timing', `check-in;dur=${durationMs}`);
      return c.json({ success: true, data: outcome.cachedResult || {} });
    }
    if (outcome.status === 'reuse-error') throw new Error('IDEMPOTENCY_KEY_REUSE');
    if (outcome.status === 'rejected') {
      if (outcome.error === 'VEHICLE_ALREADY_INSIDE' && outcome.conflictVehicle) {
        conflictVehicle = outcome.conflictVehicle;
      }
      throw new Error(outcome.error);
    }
    const durationMs = Date.now() - requestStartedAt;
    c.header('Server-Timing', `check-in;dur=${durationMs}`);
    scheduleGarageLiveNotify(c, garageId, buildCheckInLiveEvent(garageId, outcome.resultData));
    return c.json({ success: true, data: outcome.resultData });
  } catch (err: any) {
    console.error('[Worker] Check-in error:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    const body: Record<string, unknown> = { success: false, error: message };
    // 409-learn: only the ALREADY_INSIDE conflict carries the vehicle —
    // other 409s (credits, capacity) and non-409 errors stay payload-free.
    if (statusCode === 409 && conflictVehicle) {
      body.vehicle = serializeConflictVehicle(conflictVehicle);
    }
    return c.json(body, statusCode as any);
  }
});
}
