/**
 * Route 1: POST /api/vehicles/check-in.
 *
 * Body moved verbatim from server/vehicleRoutes.ts (audit Phase 3 file
 * split, 2026-11-19) — no logic changes.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { resolveDataBackend } from '../dataBackend';
import { checkInVehicleDoor } from '../db/writePort/vehicleWrites';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateIdempotencyKey, validatePlate } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from '../idempotency';
import { createOperationId, nextOperationVersion } from '../deltaProjection';
import { decideVehicleCheckIn } from '../domain/vehicleCheckIn';
import { garageDocumentToCheckInState, vehicleDocumentToCheckInState } from '../adapters/vehicleCheckInAdapter';
import { authorizeVehicleGarageScope } from '../domain/authorization';
import { debitRegularEntry, materializeCreditLedgerEntry } from '../domain/prepaidCreditLedger';
import { writeMaintainedGarageDelta, writeMaintainedGarageDailyDelta } from '../workerMaintenance';
import { lookupSubscriber, safeDateMillis } from '../workerReadHelpers';
import { getCairoDateKey } from '../projections';
import { emptyDailyReportAggregate } from '../reportAggregate';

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
    const staffId = user?.uid;

    if (!garageId || !plateNumber || !plateRaw) {
      return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
    }
    const entrantEntityId = user?.entityId;
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));

    const today = getCairoDateKey(new Date());
    const requestFingerprint = createRequestFingerprint({ garageId, plateNumber, plateRaw, type: vehicleType });
    const operationId = createOperationId(garageId, idempotencyKey || undefined);
    const resolvedStaffName = user?.displayName || (callerRole === 'admin' ? 'مدير النظام' : (callerRole === 'garage' ? 'مدير الجراج' : 'مستخدم'));

    if (resolveDataBackend(c.env) === 'd1') {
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
      return c.json({ success: true, data: outcome.resultData });
    }

    let resultData: Record<string, any> = {};

    await adminDb.runTransaction(async (t: any) => {
      // PR E (wiring audit): the idempotency probe is an independent read, so
      // it joins the parallel read batch instead of running as a serial
      // round-trip before it (~35ms saved on every check-in — the money
      // path). Inside a Firestore transaction every read completes before any
      // write is applied, so the duplicate short-circuit below still happens
      // before the first write.
      const duplicatePromise: Promise<{ isDuplicate: boolean; cachedResult?: any }> = idempotencyKey
        ? checkIdempotencyInTransaction(t, idempotencyKey, '/api/vehicles/check-in', user?.uid, requestFingerprint)
        : Promise.resolve({ isDuplicate: false });
      const garageRef = adminDb.doc(`garages/${garageId}`);
      const vehicleRef = adminDb.doc(`garages/${garageId}/vehicles/${plateRaw}`);
      const dailyStatsRef = adminDb.doc(`garages/${garageId}/daily_stats/${today}`);
      const subscriberCollection = adminDb.collection(`garages/${garageId}/subscribers`);

      let isSubscriberAuthoritative = false;
      // The subscriber lookup and the garage/vehicle/daily_stats batch are
      // independent reads, so they are issued together instead of serially.
      // This removes one serial Firestore round-trip from every check-in
      // (~35ms intra-region). Inside a transaction every read is an
      // independent :batchGet carrying the transaction token, and the REST
      // translator (firebaseWorkerAdmin.ts) is read-stateless, so concurrent
      // reads inside one transaction are safe.
      const subscriberPromise = lookupSubscriber(subscriberCollection, { plateRaw, plateNumber }, (target) => t.get(target))
        .catch((subErr: any) => {
          console.warn('[Worker Check-In] Subscriber lookup failed inside transaction:', subErr);
          throw new Error('SUBSCRIBER_LOOKUP_UNAVAILABLE', { cause: subErr });
        });
      const [duplicate, subscriber, garageSnap, vehicleSnap, dailyStatsSnap] = await Promise.all([
        duplicatePromise,
        subscriberPromise,
        t.get(garageRef),
        t.get(vehicleRef),
        t.get(dailyStatsRef)
      ]);
      if (duplicate.isDuplicate) {
        resultData = duplicate.cachedResult || {};
        return;
      }
      const startDate = subscriber?.startDate || '';
      const endDate = subscriber?.endDate || '';
      isSubscriberAuthoritative = Boolean(startDate && endDate && today >= startDate && today <= endDate);

      if (!garageSnap.exists) throw new Error('GARAGE_NOT_FOUND');
      const garageData = garageSnap.data() || {};

      const checkInGarage = garageDocumentToCheckInState(garageData, isSubscriberAuthoritative);
      const checkInVehicle = vehicleDocumentToCheckInState(vehicleSnap.exists ? vehicleSnap.data() || {} : null);
      const decision = decideVehicleCheckIn({ today }, checkInGarage, checkInVehicle);
      if (decision.ok === false) {
        // 409-learn (owner DevTools find 2026-12-01): the vehicle doc was
        // already read for this decision — attach it to the ALREADY_INSIDE
        // conflict body so the client's instant-lookup echo can learn the
        // car is inside and flip the red checkout button instead of
        // dead-ending on a toast. Zero extra reads.
        if (decision.error === 'VEHICLE_ALREADY_INSIDE' && vehicleSnap.exists) {
          conflictVehicle = vehicleSnap.data() || null;
        }
        throw new Error(decision.error);
      }
      const { isNewDay } = decision.value;
      const prepaidCreditsEnabled = garageData.billingModel === 'prepaid_credits' || typeof garageData.credits === 'number';
      let creditDebit: any = null;
      if (prepaidCreditsEnabled && !isSubscriberAuthoritative) {
        const creditResult = debitRegularEntry({
          balance: Number(garageData.credits ?? 0),
          amount: 1,
          garageId,
          actorUid: user?.uid || staffId || 'system',
          actorRole: callerRole || 'system',
          reason: 'regular_vehicle_entry',
          occurredAt: new Date().toISOString(),
          // PR D (wiring audit): when the client sends no idempotency key,
          // record the STABLE request fingerprint in the ledger entry, not the
          // random per-attempt operationId. Retries of the same logical
          // operation then produce ledger entries whose idempotencyKey can be
          // matched by audit tools (the entry doc ID still varies via
          // occurredAt, so distinct operations never collide).
          idempotencyKey: idempotencyKey || requestFingerprint,
        });
        if (creditResult.ok === false) throw new Error(creditResult.error);
        const materialized = materializeCreditLedgerEntry(creditResult.value.entry);
        if (materialized.ok === false) throw new Error(materialized.error);
        creditDebit = { ...creditResult.value, entry: materialized.value };
        t.set(adminDb.doc(`credit_ledger/${materialized.value.entryId}`), materialized.value);
      }

      t.set(vehicleRef, {
        id: plateRaw,
        plate: plateNumber,
        plateNumber,
        plateNumberRaw: plateRaw,
        type: vehicleType,
        isSubscriber: isSubscriberAuthoritative,
        entryTime: new Date(),
        status: 'inside',
        staffId: entrantEntityId || null,
        staffName: resolvedStaffName,
        enteredByUid: user?.uid || null,
        enteredByEntityId: entrantEntityId || null,
        enteredByRole: callerRole || null,
        operationId,
        operationVersion: nextOperationVersion(vehicleSnap.data()?.operationVersion),
        ...(creditDebit ? {
          creditDebit: {
            amount: creditDebit.entry.amount,
            ledgerEntryId: creditDebit.entry.entryId,
          }
        } : {})
      }, { merge: true });

      const garageUpdate: any = {
        carsInside: (garageData.carsInside || 0) + 1,
        todayCount: isNewDay ? 1 : (garageData.todayCount || 0) + 1,
        todayRevenue: isNewDay ? 0 : (garageData.todayRevenue || 0),
        lastTransactionDate: today
      };
      if (creditDebit) {
        garageUpdate.credits = creditDebit.balance;
      }

      t.set(garageRef, garageUpdate, { merge: true });

      if (!dailyStatsSnap.exists) {
        t.set(dailyStatsRef, {
          dateId: today,
          count: 1,
          limit: 0,
          revenue: 0,
          reportAggregateVersion: 1,
          report: emptyDailyReportAggregate(),
          createdAt: new Date()
        });
      } else {
        t.set(dailyStatsRef, { count: (dailyStatsSnap.data()?.count || 0) + 1 }, { merge: true });
      }

      writeMaintainedGarageDelta(t, garageId, { carsInside: 1 }, {
        garageId,
        name: garageData.name || '',
        balanceExpiry: garageData.balanceExpiry || null,
        isTrial: Boolean(garageData.isTrial),
        dailyCapacity: Number(garageData.dailyCapacity || 0),
        hourlyRate: Number(garageData.hourlyRate || 0)
      });
      writeMaintainedGarageDailyDelta(t, garageId, today, { todayEntries: 1 });

      // No activity_logs write and no movement-diary event for check-in
      // (owner decision 2026-11-30: the events diary is retired; D2 stopped
      // the log duplicate, D5 removed the diary). The durable record of the
      // visit is the vehicle doc itself plus the daily_stats counters, both
      // written transactionally above. Money notes (refunds historically,
      // commissions, credit ops) still write their own records elsewhere.

      resultData = {
        isSubscriber: isSubscriberAuthoritative,
        vehicle: {
          id: plateRaw,
          plateNumber,
          plateNumberRaw: plateRaw,
          type: vehicleType,
          status: 'inside',
          entryTime: new Date().toISOString(),
          staffId: entrantEntityId || null,
          staffName: resolvedStaffName,
          enteredByUid: user?.uid || null,
          enteredByEntityId: entrantEntityId || null,
          enteredByRole: callerRole || null,
          isSubscriber: isSubscriberAuthoritative
        },
        carsInside: Number(garageUpdate.carsInside || 0),
        dailyCount: Number(garageUpdate.todayCount || 0),
        lastTransactionDate: today,
        dailyCapacity: 0
      };
      if (creditDebit) {
        resultData.credits = creditDebit.balance;
        resultData.remainingCredits = creditDebit.balance;
        resultData.creditDebit = {
          amount: creditDebit.entry.amount,
          ledgerEntryId: creditDebit.entry.entryId,
        };
      }

      if (idempotencyKey) {
        storeIdempotencyInTransaction(t, idempotencyKey, resultData, '/api/vehicles/check-in', user?.uid, requestFingerprint);
      }
    });

    const durationMs = Date.now() - requestStartedAt;
    c.header('Server-Timing', `check-in;dur=${durationMs}`);
    return c.json({ success: true, data: resultData });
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
