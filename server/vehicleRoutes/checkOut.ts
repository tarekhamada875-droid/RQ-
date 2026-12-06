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
import { calculateVehicleCost } from '../domain/vehicleCost';
import { decideVehicleCheckOut } from '../domain/vehicleCheckOut';
import { garageDocumentToCheckOutState, vehicleDocumentToCheckOutState } from '../adapters/vehicleCheckOutAdapter';
import { authorizeVehicleGarageScope } from '../domain/authorization';
import { writeMaintainedGarageDelta, writeMaintainedGarageDailyDelta } from '../workerMaintenance';
import { getCairoDateKey } from '../projections';
import { addMoneyRounded } from '../money';
import { applyCheckoutReportDelta } from '../reportAggregate';
import { buildActivityLogEntry } from '../activityLogWriter';

// Owner decision 2026-12-05 ("go do all what is parked"): the checkout
// request may carry a manual price override — a DISCOUNT-ONLY amount the
// garage account substitutes for the computed cost (the everyday case:
// the worker gives a customer a break). Rules enforced here, not in the UI:
//   - must be a finite number, 0 <= override <= computed cost;
//   - subscribers are untouchable (their computed cost is 0, so any
//     override fails the <= bound automatically);
//   - the grace window still wins: computed cost 0 admits only override 0;
//   - every override writes an activity_logs entry (30-day TTL) naming the
//     actor, the computed cost, and the charged cost — the visit doc itself
//     is deleted by D5, so this log entry is the only durable audit trail.
export function resolveManualPriceOverride(rawOverride: unknown, computedCost: number): number | null {
  if (rawOverride === undefined || rawOverride === null) return null;
  const override = Number(rawOverride);
  if (!Number.isFinite(override) || override < 0 || override > computedCost) {
    const err: any = new Error('PRICE_OVERRIDE_INVALID');
    err.statusCode = 400;
    throw err;
  }
  return Math.round(override * 100) / 100;
}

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

      const cost = calculateVehicleCost(vehicleData, garageData);
      const manualOverride = resolveManualPriceOverride(body.priceOverride, cost);
      const effectiveCost = manualOverride ?? cost;
      const decision = decideVehicleCheckOut({ today, cost: effectiveCost }, checkOutGarage, checkOutVehicle);
      if (decision.ok === false) throw new Error(decision.error);
      const { cost: finalDecisionCost, isNewDay } = decision.value;

      // Owner decision 2026-11-30 (D5 vehicles): delete the finished visit
      // once it finishes. The check-out transaction removes the vehicle doc
      // entirely instead of leaving a status:'outside' shell behind — one
      // doc delete replaces the doc write, so a finished visit no longer
      // occupies storage forever (the largest per-garage storage item at
      // scale). The visit's durable history is the transactional
      // daily_stats + maintained-summary counters written below; legacy
      // status:'outside' docs from before this decision remain until garage
      // deletion sweeps them. Subscribers are unaffected: eligibility is
      // read fresh from the subscriber collection on every check-in, and
      // the subscriber collection itself is never touched here.
      t.delete(vehicleRef);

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

      // Price-override audit trail (owner decision 2026-12-05): the visit doc
      // is deleted above, so without this entry a discounted checkout would
      // leave no durable record of what was charged and why. 30-day TTL is
      // the accepted window for operational overrides.
      if (manualOverride !== null) {
        t.set(adminDb.collection('activity_logs').doc(), buildActivityLogEntry({
          garageId,
          garageName: garageData.name || '',
          actionType: 'price_override',
          actorUid: user?.uid || null,
          actorRole: user?.role || null,
          vehicleId,
          plateNumber: vehicleData.plateNumber || null,
          computedCost: cost,
          chargedCost: finalDecisionCost,
          timestamp: new Date(),
        }));
      }

      // PR E (wiring audit): no activity_logs write for check-out — the day's
      // daily_stats doc carries the same numbers for the one consumer that
      // read check_out logs. Owner decision 2026-11-30 (D2 stop both, D5
      // diary retirement): the vehicle_exited diary event is gone too. With
      // D5 the visit's vehicle doc is deleted in the transaction above, so
      // the durable record of a finished visit is exactly the daily_stats
      // counters written above. Money notes (commissions, credit ops) still
      // write their own records elsewhere.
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
