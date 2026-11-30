/**
 * Route 2: POST /api/vehicles/check-out.
 *
 * Body moved verbatim from server/vehicleRoutes.ts (audit Phase 3 file
 * split, 2026-11-19) — no logic changes.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateIdempotencyKey, normalizePlateRaw } from '../validation';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from '../idempotency';
import { recordDomainEventInTransaction } from '../events';
import { calculateVehicleCost } from '../domain/vehicleCost';
import { createOperationId, createVehicleDelta, nextOperationVersion } from '../deltaProjection';
import { decideVehicleCheckOut } from '../domain/vehicleCheckOut';
import { garageDocumentToCheckOutState, vehicleDocumentToCheckOutState } from '../adapters/vehicleCheckOutAdapter';
import { authorizeVehicleGarageScope } from '../domain/authorization';
import { writeMaintainedGarageDelta, writeMaintainedGarageDailyDelta } from '../workerMaintenance';
import { getCairoDateKey } from '../projections';
import { addMoneyRounded } from '../money';
import { applyCheckoutReportDelta } from '../reportAggregate';

export function registerVehicleCheckOut(app: WorkerApp): void {
// Route 2: POST /api/vehicles/check-out
app.post('/api/vehicles/check-out', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { garageId: bodyGarageId, vehicleId } = body;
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

    if (!garageId || !vehicleId) {
      return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
    }
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const requestFingerprint = createRequestFingerprint({ garageId, vehicleId });

    const operationId = createOperationId(garageId, idempotencyKey || undefined);

    let checkoutResult: any = { cost: 0 };

    await adminDb.runTransaction(async (t: any) => {
      // PR E (wiring audit): the idempotency probe is an independent read, so
      // it joins the parallel read batch instead of running as a serial
      // round-trip before it (~35ms saved on every check-out). Inside a
      // Firestore transaction every read completes before any write is
      // applied, so the duplicate short-circuit below still happens before
      // the first write.
      const duplicatePromise: Promise<{ isDuplicate: boolean; cachedResult?: any }> = idempotencyKey
        ? checkIdempotencyInTransaction(t, idempotencyKey, '/api/vehicles/check-out', user?.uid, requestFingerprint)
        : Promise.resolve({ isDuplicate: false });
      const canonicalVehicleId = normalizePlateRaw(vehicleId) || vehicleId;
      const garageRef = adminDb.doc(`garages/${garageId}`);
      let vehicleRef = adminDb.doc(`garages/${garageId}/vehicles/${vehicleId}`);
      const today = getCairoDateKey(new Date());
      const dailyStatsRef = adminDb.doc(`garages/${garageId}/daily_stats/${today}`);

      const [duplicate, garageSnap, firstVehicleSnap, dailyStatsSnap] = await Promise.all([
        duplicatePromise,
        t.get(garageRef),
        t.get(vehicleRef),
        t.get(dailyStatsRef)
      ]);
      if (duplicate.isDuplicate) {
        checkoutResult = duplicate.cachedResult || { cost: 0 };
        return;
      }

      // Reassignable: the canonical-plate fallback below may swap the doc.
      let vehicleSnap = firstVehicleSnap;
      if (!vehicleSnap.exists && canonicalVehicleId !== vehicleId) {
        const altRef = adminDb.doc(`garages/${garageId}/vehicles/${canonicalVehicleId}`);
        const altSnap = await t.get(altRef);
        if (altSnap.exists) {
          vehicleRef = altRef;
          vehicleSnap = altSnap;
        }
      }

      const garageData = garageSnap.exists ? garageSnap.data() || {} : {};
      const vehicleData = vehicleSnap.exists ? vehicleSnap.data() || {} : {};
      const checkOutGarage = garageDocumentToCheckOutState(garageSnap.exists ? garageData : null);
      const checkOutVehicle = vehicleDocumentToCheckOutState(vehicleSnap.exists ? vehicleData : null);
      const preflight = decideVehicleCheckOut({ today, cost: 0 }, checkOutGarage, checkOutVehicle);
      if (preflight.ok === false) throw new Error(preflight.error);

      const resolvedStaffName = user?.displayName || (callerRole === 'admin' ? 'مدير النظام' : (callerRole === 'garage' ? 'مدير الجراج' : 'مستخدم'));

      const cost = calculateVehicleCost(vehicleData, garageData);
      const decision = decideVehicleCheckOut({ today, cost }, checkOutGarage, checkOutVehicle);
      if (decision.ok === false) throw new Error(decision.error);
      const { cost: finalDecisionCost, isNewDay } = decision.value;

      t.set(vehicleRef, {
        status: 'outside',
        exitTime: new Date(),
        totalCost: finalDecisionCost,
        operationId,
        operationVersion: nextOperationVersion(vehicleData.operationVersion)
      }, { merge: true });

      const updatedGarageState = {
        totalRevenue: addMoneyRounded(garageData.totalRevenue, finalDecisionCost),
        totalVehiclesOut: (garageData.totalVehiclesOut || 0) + 1,
        todayRevenue: isNewDay ? finalDecisionCost : addMoneyRounded(garageData.todayRevenue, finalDecisionCost),
        todayCount: isNewDay ? 0 : (garageData.todayCount || 0),
        lastTransactionDate: today,
        carsInside: Math.max(0, (garageData.carsInside || 0) - 1)
      };
      t.set(garageRef, updatedGarageState, { merge: true });
      checkoutResult = { cost: finalDecisionCost, ...updatedGarageState };

      if (!dailyStatsSnap.exists) {
        t.set(dailyStatsRef, {
          dateId: today,
          count: 0,
          revenue: finalDecisionCost,
          reportAggregateVersion: 1,
          report: applyCheckoutReportDelta(undefined, {
            type: vehicleData.type || 'hourly',
            amount: finalDecisionCost
          }),
          createdAt: new Date()
        });
      } else {
        const dailyStatsData = dailyStatsSnap.data() || {};
        const reportUpdate = dailyStatsData.reportAggregateVersion === 1
          ? {
              reportAggregateVersion: 1,
              report: applyCheckoutReportDelta(dailyStatsData.report, {
                type: vehicleData.type || 'hourly',
                amount: finalDecisionCost
              })
            }
          : {};
        t.set(dailyStatsRef, {
          revenue: addMoneyRounded(dailyStatsData.revenue, finalDecisionCost),
          ...reportUpdate
        }, { merge: true });
      }

      writeMaintainedGarageDelta(t, garageId, { carsInside: -1 }, {
        garageId,
        name: garageData.name || '',
        balanceExpiry: garageData.balanceExpiry || null,
        isTrial: Boolean(garageData.isTrial),
        dailyCapacity: Number(garageData.dailyCapacity || 0),
        hourlyRate: Number(garageData.hourlyRate || 0)
      });
      writeMaintainedGarageDailyDelta(t, garageId, today, { todayRevenue: finalDecisionCost, todayExits: 1 });

      // PR E (wiring audit): no activity_logs write for check-out — the
      // vehicle_exited domain event below already carries the same data
      // (plates, type, staff, amount, entry time). This removes the duplicate
      // record of the same fact (1 write saved per check-out, ~20,000/day at
      // fleet scale), mirroring the identical dedup already done for
      // check-in. The reports view's fallback stats now come from the day's
      // daily_stats doc instead of check_out activity logs.
      recordDomainEventInTransaction(t, adminDb, {
        garageId,
        aggregateType: 'vehicle',
        aggregateId: vehicleId,
        eventType: 'vehicle_exited',
        actorUid: user?.uid || staffId || 'system',
        actorRole: callerRole || 'system',
        idempotencyKey: idempotencyKey || undefined,
        payload: {
          plateNumber: vehicleData.plateNumber || vehicleId,
          plateNumberRaw: vehicleData.plateNumberRaw || vehicleId,
          type: vehicleData.type || 'hourly',
          isSubscriber: !!vehicleData.isSubscriber,
          cost: finalDecisionCost,
          entryTime: vehicleData.entryTime,
          staffId: staffId || null,
          staffName: resolvedStaffName,
          operationId,
          operationVersion: nextOperationVersion(vehicleData.operationVersion),
          projectionDelta: createVehicleDelta('vehicle_exited', finalDecisionCost)
        }
      });
      if (idempotencyKey) {
        storeIdempotencyInTransaction(t, idempotencyKey, checkoutResult, '/api/vehicles/check-out', user?.uid, requestFingerprint);
      }
    });

    return c.json({ success: true, data: checkoutResult });
  } catch (err: any) {
    console.error('[Worker] Check-out error:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});
}
