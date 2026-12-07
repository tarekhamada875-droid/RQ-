/**
 * POST /api/vehicles/change-type — parked item #2 (owner "go do all what is
 * parked", 2026-12-06): the entry type (ساعة / مبيت) used to be frozen at
 * check-in, and since Delete-Anytime the only correction was delete +
 * re-enter — which RESET the entry time and let a customer underpay. This
 * route lets the ENTRANT switch an inside car's type while PRESERVING the
 * original entry time, so the bill is computed from the true stay.
 *
 * Authority model mirrors POST /api/vehicles/delete exactly:
 *   - the caller must be the account that entered the vehicle
 *     (enteredByEntityId + enteredByRole) — no role bypasses this, and
 *     legacy records without stable entrant metadata are uncorrectable;
 *   - the vehicle must still be status 'inside';
 *   - same idempotency contract (stable intent key, transaction-scoped
 *     probe joined with the parallel read batch).
 *
 * Money rules: the type only defines the TARIFF applied at checkout, so a
 * type change touches NO counters — carsInside, todayCount, daily_stats and
 * the maintained summaries are all unaffected. The checkout Worker applies
 * the new tariff through calculateVehicleCost exactly as before.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateIdempotencyKey, normalizePlateRaw } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from '../idempotency';
import { recordDomainEventInTransaction } from '../events';
import { createOperationId, nextOperationVersion } from '../deltaProjection';
import { canMutateGarageOwnedData } from '../domain/authorization';
import { buildActivityLogEntry } from '../activityLogWriter';
import { resolveDataBackend } from '../dataBackend';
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

    if (resolveDataBackend(c.env) === 'd1') {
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
    }

    await adminDb.runTransaction(async (t: any) => {
      // Idempotency probe joins the parallel read batch (same rationale as
      // check-in/delete) — the duplicate short-circuit happens before the
      // first write.
      const duplicatePromise: Promise<{ isDuplicate: boolean; cachedResult?: any }> = idempotencyKey
        ? checkIdempotencyInTransaction(
            t,
            idempotencyKey,
            VEHICLE_TYPE_CHANGE_IDEMPOTENCY_SCOPE,
            user?.uid,
            requestFingerprint
          )
        : Promise.resolve({ isDuplicate: false });
      const operationId = createOperationId(garageId, idempotencyKey || undefined);
      const garageRef = adminDb.doc(`garages/${garageId}`);
      let vehicleRef = adminDb.doc(`garages/${garageId}/vehicles/${vehicleId}`);

      const [duplicate, garageDoc, firstVehicleDoc] = await Promise.all([
        duplicatePromise,
        t.get(garageRef),
        t.get(vehicleRef)
      ]);
      if (duplicate.isDuplicate) return;

      // Reassignable: the canonical-plate fallback (same as delete).
      let vehicleDoc = firstVehicleDoc;
      if (!vehicleDoc.exists && canonicalVehicleId !== vehicleId) {
        const altRef = adminDb.doc(`garages/${garageId}/vehicles/${canonicalVehicleId}`);
        const altSnap = await t.get(altRef);
        if (altSnap.exists) {
          vehicleRef = altRef;
          vehicleDoc = altSnap;
        }
      }

      if (!garageDoc.exists) throw new Error('GARAGE_NOT_FOUND');
      if (!vehicleDoc.exists) throw new Error('VEHICLE_NOT_FOUND');

      const garageData = garageDoc.data() || {};
      const vehicleData = vehicleDoc.data() || {};

      if (!canMutateGarageOwnedData(garageData)) throw new Error('GARAGE_DELETION_IN_PROGRESS');

      const entrantEntityId = vehicleData.enteredByEntityId;
      const entrantRole = vehicleData.enteredByRole;
      const callerEntityId = user?.entityId;

      // Owner rule (2026-12-04): only the account that entered the vehicle
      // can correct it — no role bypasses this. Legacy records without
      // stable entrant metadata are uncorrectable (fail-closed).
      if (!callerEntityId || entrantEntityId !== callerEntityId || entrantRole !== callerRole) {
        throw new Error('CORRECTION_FORBIDDEN: Only the account that entered the vehicle can correct it');
      }

      if (vehicleData.status !== 'inside') {
        throw new Error('VEHICLE_ALREADY_OUTSIDE');
      }

      const previousType = vehicleData.type === 'overnight' ? 'overnight' : 'hourly';

      // Idempotent no-op: same type requested twice (or a retry after an
      // ambiguous network failure) — nothing to write, still a success.
      if (previousType === type) {
        if (idempotencyKey) {
          storeIdempotencyInTransaction(
            t,
            idempotencyKey,
            { success: true },
            VEHICLE_TYPE_CHANGE_IDEMPOTENCY_SCOPE,
            user?.uid,
            requestFingerprint
          );
        }
        return;
      }

      // The type only defines the tariff — no counters move. The entryTime
      // is deliberately PRESERVED (that is the entire point of this route).
      t.set(
        vehicleRef,
        {
          type,
          operationVersion: nextOperationVersion(vehicleData.operationVersion)
        },
        { merge: true }
      );

      const resolvedStaffName = user?.displayName || (callerRole === 'admin' ? 'مدير النظام' : (garageData.name || 'مدير الجراج'));

      // Audit trail: the receipt's price preview follows the doc, so this
      // entry is the durable record of who retariffed which visit and when.
      const logRef = adminDb.collection('activity_logs').doc();
      t.set(logRef, buildActivityLogEntry({
        garageId,
        garageName: garageData.name || '',
        staffId: user?.uid || null,
        staffName: resolvedStaffName,
        actionType: 'entry_type_change',
        plateNumber: vehicleData.plateNumber || vehicleId,
        previousType,
        newType: type,
        timestamp: new Date(),
        amount: 0
      }));

      recordDomainEventInTransaction(t, adminDb, {
        garageId,
        aggregateType: 'vehicle',
        aggregateId: vehicleId,
        eventType: 'vehicle_type_changed',
        actorUid: user?.uid || 'system',
        actorRole: callerRole || 'system',
        idempotencyKey: idempotencyKey || undefined,
        payload: {
          plateNumber: vehicleData.plateNumber || vehicleId,
          plateNumberRaw: vehicleData.plateNumberRaw || vehicleId,
          previousType,
          newType: type,
          entryTime: vehicleData.entryTime?.toDate ? vehicleData.entryTime.toDate().toISOString() : (vehicleData.entryTime || null),
          staffId: user?.uid || null,
          staffName: resolvedStaffName,
          operationId,
          operationVersion: nextOperationVersion(vehicleData.operationVersion)
        }
      });

      if (idempotencyKey) {
        storeIdempotencyInTransaction(
          t,
          idempotencyKey,
          { success: true },
          VEHICLE_TYPE_CHANGE_IDEMPOTENCY_SCOPE,
          user?.uid,
          requestFingerprint
        );
      }
    });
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
