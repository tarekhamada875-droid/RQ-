/**
 * POST /api/vehicles/delete — owner rule (2026-12-05, supersedes the
 * 2026-12-04 5-minute window): deletion is allowed at ANY age after the
 * check-in — the visit and its receipt are erased as if the car never
 * existed. Still ONLY by the entrant account, with NO daily cap, and the
 * credit consumed at check-in is NEVER returned. No role bypasses the
 * entrant rule. Refunds remain permanently disabled (audit B3).
 *
 * Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateIdempotencyKey, normalizePlateRaw } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { createRequestFingerprint } from '../idempotency';
import { parseMoneyAmount } from '../money';
import { deleteVehicleDoor } from '../db/writePort/vehicleWrites';

export function registerVehicleDelete(app: WorkerApp): void {
// Vehicle correction is deletion-only; refunds are no longer supported.
const VEHICLE_DELETE_REFUND_IDEMPOTENCY_SCOPE = '/api/vehicles/delete-refund';

// Route 3 & 4: POST /api/vehicles/delete & POST /api/vehicles/refund
const handleVehicleDeleteOrRefund = async (c: any) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { garageId: bodyGarageId, vehicleId, refundAmount } = body;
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

    const staffId = user?.uid;

    if (!garageId || !vehicleId) {
      return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
    }

    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    // Audit B3 (Phase 3, 2026-11-06): refunds are permanently disabled.
    // The early return below rejects any requestedRefund > 0 with a 410,
    // so the operation is always 'delete' and the event type is always
    // 'vehicle_deleted'.
    const requestedRefund = refundAmount === undefined || refundAmount === null || refundAmount === '' ? 0 : parseMoneyAmount(refundAmount);
    if (requestedRefund === null) return c.json({ success: false, error: 'INVALID_REFUND_AMOUNT' }, 400);
    if (requestedRefund > 0) return c.json({ success: false, error: 'REFUNDS_NOT_SUPPORTED' }, 410);
    const canonicalVehicleId = normalizePlateRaw(vehicleId) || vehicleId;
    const requestFingerprint = createRequestFingerprint({
      garageId,
      vehicleId: canonicalVehicleId,
      operation: 'delete',
      refundAmount: 0
    });

    // Firebase erasure PR 2 batch 3 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await deleteVehicleDoor(c.env.DB, {
      garageId,
      vehicleId,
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
    console.error('[Worker] Delete/refund error:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    const errorResponse = { success: false, error: message };
    return c.json(
      err?.message === 'IDEMPOTENCY_KEY_REUSE'
        ? { ...errorResponse, code: 'IDEMPOTENCY_KEY_REUSE' }
        : errorResponse,
      statusCode as any
    );
  }
};

app.post('/api/vehicles/delete', requireWorkerAuth, handleVehicleDeleteOrRefund);
}
