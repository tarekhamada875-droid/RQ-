/**
 * Vehicle write doors — D1 counterparts of the /api/vehicles/* money routes
 * (Phase 3 PR 8). Same contracts as server/vehicleRoutes/: the pure domain
 * decision helpers (decideVehicleCheckIn) and the prepaid-credit ledger
 * domain are reused as-is, the debit is a guarded conditional UPDATE
 * (credits can never go negative — the SQL trigger backs the domain check),
 * and daily_stats / maintained summaries / idempotency records are written
 * in the same logical step.
 */
import { firstRow, runStmt, type D1Db, type Row } from '../repos/rows';
import { getVehicleDoc, upsertVehicle, deleteVehicle } from '../repos/vehicles';
import { getGarageDoc, debitCreditsGuarded, applyCheckInCounters, applyCheckOutCounters } from '../repos/garages';
import { lookupSubscriberByPlate } from '../repos/subscribers';
import { insertLedgerEntry } from '../repos/creditLedger';
import { insertActivityLog } from '../repos/activityLogs';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import { bumpMaintainedGarageDailyDelta } from './subscriberWrites';
import { garageDocumentToCheckInState, vehicleDocumentToCheckInState } from '../../adapters/vehicleCheckInAdapter';
import { decideVehicleCheckIn } from '../../domain/vehicleCheckIn';
import { decideVehicleCheckOut, resolveManualPriceOverride } from '../../domain/vehicleCheckOut';
import { garageDocumentToCheckOutState, vehicleDocumentToCheckOutState } from '../../adapters/vehicleCheckOutAdapter';
import { calculateVehicleCost } from '../../domain/vehicleCost';
import { debitRegularEntry, materializeCreditLedgerEntry } from '../../domain/prepaidCreditLedger';
import { createOperationId, nextOperationVersion } from '../../deltaProjection';
import { canMutateGarageOwnedData } from '../../domain/authorization';
import { insertDomainEventD1 } from '../repos/events';
import { emptyDailyReportAggregate, applyCheckoutReportDelta } from '../../reportAggregate';
import { normalizePlateRaw } from '../../validation';
import { getCairoDateKey } from '../../projections';
import { addMoneyRounded } from '../../money';
import { buildActivityLogEntry } from '../../activityLogWriter';

function encodeMaintainedValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  return value ?? null;
}

/**
 * The maintained_summary/current counter bump with metadata — the D1
 * mirror of writeMaintainedGarageDelta (FieldValue.increment upsert).
 */
async function bumpMaintainedGarageDelta(
  db: D1Db,
  garageId: string,
  delta: Record<string, number>,
  metadata: Record<string, unknown>,
  now = Date.now()
): Promise<void> {
  const metadataColumns = ['name', 'balanceExpiry', 'isTrial', 'dailyCapacity', 'hourlyRate'];
  const deltaColumns = Object.keys(delta);
  const deltaInsert = deltaColumns.length > 0 ? `, ${deltaColumns.join(', ')}` : '';
  const deltaValues = deltaColumns.length > 0 ? `, ${deltaColumns.map(() => '?').join(', ')}` : '';
  const deltaUpdate = deltaColumns.length > 0
    ? `, ${deltaColumns.map((column) => `${column} = COALESCE(${column}, 0) + excluded.${column}`).join(', ')}`
    : '';
  const params: unknown[] = [
    garageId, 'current', MAINTAINED_SUMMARY_VERSION, garageId,
    ...metadataColumns.map((column) => encodeMaintainedValue(metadata[column])),
    ...deltaColumns.map((column) => Number(delta[column] || 0)),
    now
  ];
  await runStmt(
    db,
    `INSERT INTO maintained_summary
       (garageId, docId, schemaVersion, garageIdValue, ${metadataColumns.join(', ')}${deltaInsert}, updatedAt)
     VALUES (?, ?, ?, ?, ${metadataColumns.map(() => '?').join(', ')}${deltaValues}, ?)
     ON CONFLICT (garageId, docId) DO UPDATE SET
       schemaVersion = excluded.schemaVersion,
       garageIdValue = COALESCE(excluded.garageIdValue, garageIdValue),
       ${metadataColumns.map((column) => `${column} = COALESCE(excluded.${column}, ${column})`).join(', ')}${deltaUpdate},
       updatedAt = excluded.updatedAt`,
    ...params
  );
}

export interface VehicleCheckInActor {
  actorUid: string;
  actorRole: string;
  actorEntityId: string | null;
  staffName: string;
}

export interface CheckInVehicleDoorArgs extends VehicleCheckInActor {
  garageId: string;
  plateNumber: string;
  plateRaw: string;
  vehicleType: string;
  today: string;
  operationId: string;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  now?: number;
}

export type CheckInVehicleOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'rejected'; error: string; conflictVehicle: (Row & { id: string }) | null }
  | { status: 'checked-in'; resultData: Row };

/**
 * POST /api/vehicles/check-in under D1. Mirrors the Firestore transaction
 * read-by-read: idempotency probe, garage/vehicle/subscriber reads, the
 * pure check-in decision, the guarded prepaid debit, then the vehicle,
 * garage-counter, daily_stats, and maintained-summary writes.
 */
export async function checkInVehicleDoor(
  db: D1Db,
  args: CheckInVehicleDoorArgs
): Promise<CheckInVehicleOutcome> {
  const now = args.now ?? Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/vehicles/check-in',
      actorUid: args.actorUid || null,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  const garageDoc = await getGarageDoc(db, args.garageId);
  const vehicleDoc = await getVehicleDoc(db, args.garageId, args.plateRaw);
  const subscriber = await lookupSubscriberByPlate(db, args.garageId, {
    plateRaw: args.plateRaw,
    plateNumber: args.plateNumber
  });

  const startDate = subscriber?.startDate || '';
  const endDate = subscriber?.endDate || '';
  const isSubscriberAuthoritative = Boolean(startDate && endDate && args.today >= startDate && args.today <= endDate);

  const decision = decideVehicleCheckIn(
    { today: args.today },
    garageDocumentToCheckInState(garageDoc, isSubscriberAuthoritative),
    vehicleDocumentToCheckInState(vehicleDoc)
  );
  if (decision.ok === false) {
    return {
      status: 'rejected',
      error: decision.error,
      conflictVehicle: decision.error === 'VEHICLE_ALREADY_INSIDE' ? vehicleDoc : null
    };
  }
  const { isNewDay } = decision.value;

  const garageData: Row = garageDoc || {};
  const prepaidCreditsEnabled = garageData.billingModel === 'prepaid_credits' || typeof garageData.credits === 'number';
  let creditDebit: { balance: number; entry: Row & { entryId: string; amount: number } } | null = null;
  if (prepaidCreditsEnabled && !isSubscriberAuthoritative) {
    const validated = debitRegularEntry({
      balance: Number(garageData.credits ?? 0),
      amount: 1,
      garageId: args.garageId,
      actorUid: args.actorUid || 'system',
      actorRole: args.actorRole || 'system',
      reason: 'regular_vehicle_entry',
      occurredAt: new Date(now).toISOString(),
      idempotencyKey: args.idempotencyKey || args.requestFingerprint || '',
    });
    if (validated.ok === false) {
      return { status: 'rejected', error: validated.error, conflictVehicle: null };
    }
    const guarded = await debitCreditsGuarded(db, args.garageId, 1, now);
    if (guarded.ok === false) {
      return { status: 'rejected', error: guarded.error, conflictVehicle: null };
    }
    const materialized = materializeCreditLedgerEntry({
      ...validated.value.entry,
      balanceBefore: guarded.balanceAfter + 1,
      balanceAfter: guarded.balanceAfter,
    });
    if (materialized.ok === false) {
      return { status: 'rejected', error: materialized.error, conflictVehicle: null };
    }
    creditDebit = { ...validated.value, balance: guarded.balanceAfter, entry: materialized.value as unknown as Row & { entryId: string; amount: number } };
    await insertLedgerEntry(db, {
      id: materialized.value.entryId,
      garageId: materialized.value.garageId,
      garageName: null,
      kind: materialized.value.kind,
      amount: materialized.value.amount,
      balanceBefore: materialized.value.balanceBefore,
      balanceAfter: materialized.value.balanceAfter,
      actorUid: materialized.value.actorUid,
      actorRole: materialized.value.actorRole,
      reason: materialized.value.reason,
      occurredAt: materialized.value.occurredAt,
      idempotencyKey: materialized.value.idempotencyKey,
      extra: { entryId: materialized.value.entryId }
    });
  }

  await upsertVehicle(db, args.garageId, args.plateRaw, {
    plate: args.plateNumber,
    plateNumber: args.plateNumber,
    plateNumberRaw: args.plateRaw,
    type: args.vehicleType,
    isSubscriber: isSubscriberAuthoritative,
    entryTime: new Date(now),
    status: 'inside',
    staffId: args.actorEntityId || null,
    staffName: args.staffName,
    enteredByUid: args.actorUid || null,
    enteredByEntityId: args.actorEntityId || null,
    enteredByRole: args.actorRole || null,
    operationId: args.operationId,
    operationVersion: nextOperationVersion(vehicleDoc?.operationVersion),
    ...(creditDebit ? {
      creditDebitJson: {
        amount: creditDebit.entry.amount,
        ledgerEntryId: creditDebit.entry.entryId,
      }
    } : {})
  });

  await applyCheckInCounters(db, args.garageId, {
    today: args.today,
    isNewDay,
    carsInsideDelta: 1
  }, now);

  const statsRow = await firstRow(
    db, 'SELECT count FROM daily_stats WHERE garageId = ? AND dateId = ?', args.garageId, args.today
  );
  if (!statsRow) {
    await runStmt(
      db,
      `INSERT INTO daily_stats (garageId, dateId, count, limitValue, revenue, reportAggregateVersion, reportJson, createdAt)
       VALUES (?, ?, 1, 0, 0, 1, ?, ?)`,
      args.garageId, args.today, JSON.stringify(emptyDailyReportAggregate()), now
    );
  } else {
    await runStmt(
      db,
      'UPDATE daily_stats SET count = COALESCE(count, 0) + 1 WHERE garageId = ? AND dateId = ?',
      args.garageId, args.today
    );
  }

  await bumpMaintainedGarageDelta(db, args.garageId, { carsInside: 1 }, {
    name: garageData.name || '',
    balanceExpiry: garageData.balanceExpiry || null,
    isTrial: Boolean(garageData.isTrial),
    dailyCapacity: Number(garageData.dailyCapacity || 0),
    hourlyRate: Number(garageData.hourlyRate || 0)
  }, now);
  await bumpMaintainedGarageDailyDelta(db, args.garageId, args.today, { todayEntries: 1 }, now);

  const countersRow = await firstRow(
    db, 'SELECT carsInside, todayCount FROM garages WHERE id = ?', args.garageId
  );
  const resultData: Row = {
    isSubscriber: isSubscriberAuthoritative,
    vehicle: {
      id: args.plateRaw,
      plateNumber: args.plateNumber,
      plateNumberRaw: args.plateRaw,
      type: args.vehicleType,
      status: 'inside',
      entryTime: new Date(now).toISOString(),
      staffId: args.actorEntityId || null,
      staffName: args.staffName,
      enteredByUid: args.actorUid || null,
      enteredByEntityId: args.actorEntityId || null,
      enteredByRole: args.actorRole || null,
      isSubscriber: isSubscriberAuthoritative
    },
    carsInside: Number(countersRow?.carsInside ?? 1),
    dailyCount: Number(countersRow?.todayCount ?? 1),
    lastTransactionDate: args.today,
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

  if (claimId) {
    await saveIdempotencyResult(db, claimId, resultData);
  }
  return { status: 'checked-in', resultData };
}

export interface CheckOutVehicleDoorArgs {
  garageId: string;
  vehicleId: string;
  priceOverride?: unknown;
  actorUid: string;
  actorRole: string;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  now?: number;
}

export type CheckOutVehicleOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'rejected'; error: string }
  | { status: 'checked-out'; resultData: Row };

/**
 * POST /api/vehicles/check-out under D1. Mirrors the Firestore transaction:
 * idempotency probe, garage/vehicle reads with the canonical-plate fallback,
 * the preflight + cost + price-override + final decisions, then the vehicle
 * DELETE (owner decision 2026-11-30, D5 — the finished visit is deleted, not
 * shelved), garage counters, daily_stats report delta, maintained summaries,
 * and the price-override audit log.
 */
export async function checkOutVehicleDoor(
  db: D1Db,
  args: CheckOutVehicleDoorArgs
): Promise<CheckOutVehicleOutcome> {
  const now = args.now ?? Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/vehicles/check-out',
      actorUid: args.actorUid || null,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  const canonicalVehicleId = normalizePlateRaw(args.vehicleId) || args.vehicleId;
  const garageDoc = await getGarageDoc(db, args.garageId);
  let vehicleDoc = await getVehicleDoc(db, args.garageId, args.vehicleId);
  if (!vehicleDoc && canonicalVehicleId !== args.vehicleId) {
    const altDoc = await getVehicleDoc(db, args.garageId, canonicalVehicleId);
    if (altDoc) vehicleDoc = altDoc;
  }
  const today = getCairoDateKey(new Date(now));
  const statsRow = await firstRow(
    db, 'SELECT * FROM daily_stats WHERE garageId = ? AND dateId = ?', args.garageId, today
  );

  const checkOutGarage = garageDocumentToCheckOutState(garageDoc);
  const checkOutVehicle = vehicleDocumentToCheckOutState(vehicleDoc);
  const preflight = decideVehicleCheckOut({ today, cost: 0 }, checkOutGarage, checkOutVehicle);
  if (preflight.ok === false) return { status: 'rejected', error: preflight.error };

  const garageData: Row = garageDoc || {};
  const vehicleData: Row = vehicleDoc || {};
  const cost = calculateVehicleCost(vehicleData as any, garageData as any);
  let manualOverride: number | null = null;
  try {
    manualOverride = resolveManualPriceOverride(args.priceOverride, cost);
  } catch {
    return { status: 'rejected', error: 'PRICE_OVERRIDE_INVALID' };
  }
  const effectiveCost = manualOverride ?? cost;
  const decision = decideVehicleCheckOut({ today, cost: effectiveCost }, checkOutGarage, checkOutVehicle);
  if (decision.ok === false) return { status: 'rejected', error: decision.error };
  const { cost: finalDecisionCost, isNewDay } = decision.value;

  await deleteVehicle(db, args.garageId, String(vehicleData.id));

  const updatedGarageState = {
    totalRevenue: addMoneyRounded(garageData.totalRevenue, finalDecisionCost),
    totalVehiclesOut: Number(garageData.totalVehiclesOut || 0) + 1,
    todayRevenue: isNewDay ? finalDecisionCost : addMoneyRounded(garageData.todayRevenue, finalDecisionCost),
    todayCount: isNewDay ? 0 : (garageData.todayCount || 0),
    lastTransactionDate: today,
    carsInside: Math.max(0, Number(garageData.carsInside || 0) - 1)
  };
  await applyCheckOutCounters(db, args.garageId, {
    carsInsideDelta: -1,
    todayRevenueDelta: finalDecisionCost,
    totalRevenueDelta: finalDecisionCost,
    totalAdminRevenueDelta: 0,
    totalVehiclesOutDelta: 1,
    today,
    isNewDay
  }, now);
  const resultData: Row = { cost: finalDecisionCost, ...updatedGarageState };

  const vehicleType = vehicleData.type || 'hourly';
  if (!statsRow) {
    await runStmt(
      db,
      `INSERT INTO daily_stats (garageId, dateId, count, limitValue, revenue, reportAggregateVersion, reportJson, createdAt)
       VALUES (?, ?, 0, NULL, ?, 1, ?, ?)`,
      args.garageId, today, finalDecisionCost,
      JSON.stringify(applyCheckoutReportDelta(undefined, { type: vehicleType, amount: finalDecisionCost })),
      now
    );
  } else {
    const revenue = addMoneyRounded(statsRow.revenue, finalDecisionCost);
    if (Number(statsRow.reportAggregateVersion) === 1) {
      const report = applyCheckoutReportDelta(
        statsRow.reportJson ? JSON.parse(String(statsRow.reportJson)) : undefined,
        { type: vehicleType, amount: finalDecisionCost }
      );
      await runStmt(
        db,
        'UPDATE daily_stats SET revenue = ?, reportJson = ? WHERE garageId = ? AND dateId = ?',
        revenue, JSON.stringify(report), args.garageId, today
      );
    } else {
      await runStmt(
        db,
        'UPDATE daily_stats SET revenue = ? WHERE garageId = ? AND dateId = ?',
        revenue, args.garageId, today
      );
    }
  }

  await bumpMaintainedGarageDelta(db, args.garageId, { carsInside: -1 }, {
    name: garageData.name || '',
    balanceExpiry: garageData.balanceExpiry || null,
    isTrial: Boolean(garageData.isTrial),
    dailyCapacity: Number(garageData.dailyCapacity || 0),
    hourlyRate: Number(garageData.hourlyRate || 0)
  }, now);
  await bumpMaintainedGarageDailyDelta(db, args.garageId, today, {
    todayRevenue: finalDecisionCost,
    todayExits: 1
  }, now);

  // Price-override audit trail (owner decision 2026-12-05): the visit doc is
  // deleted above, so without this entry a discounted checkout would leave no
  // durable record of what was charged and why. 30-day TTL.
  if (manualOverride !== null) {
    const activityEntry = buildActivityLogEntry({
      garageId: args.garageId,
      garageName: garageData.name || '',
      actionType: 'price_override',
      actorUid: args.actorUid || null,
      actorRole: args.actorRole || null,
      vehicleId: args.vehicleId,
      plateNumber: vehicleData.plateNumber || null,
      computedCost: cost,
      chargedCost: finalDecisionCost,
      timestamp: new Date(now),
    });
    await insertActivityLog(db, {
      id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      garageId: args.garageId,
      actionType: 'price_override',
      actorUid: args.actorUid || null,
      actorRole: args.actorRole || null,
      timestamp: now,
      expireAt: activityEntry.expireAt instanceof Date ? activityEntry.expireAt.getTime() : Number(activityEntry.expireAt),
      payload: {
        garageName: activityEntry.garageName,
        vehicleId: activityEntry.vehicleId,
        plateNumber: activityEntry.plateNumber,
        computedCost: activityEntry.computedCost,
        chargedCost: activityEntry.chargedCost
      }
    });
  }

  if (claimId) {
    await saveIdempotencyResult(db, claimId, resultData);
  }
  return { status: 'checked-out', resultData };
}

export interface DeleteVehicleDoorArgs {
  garageId: string;
  vehicleId: string;
  actorUid: string;
  actorRole: string;
  actorEntityId: string | null;
  staffName?: string | null;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  now?: number;
}

export type DeleteVehicleOutcome =
  | { status: 'duplicate' }
  | { status: 'reuse-error' }
  | { status: 'rejected'; error: string }
  | { status: 'deleted' };

/**
 * POST /api/vehicles/delete under D1. Owner rules encoded here: deletion at
 * ANY age, ONLY by the entrant account (no role bypass), no daily cap, the
 * check-in credit is NEVER returned, refunds are disabled upstream. Same
 * counter corrections, maintained-summary bumps, audit log, and
 * vehicle_deleted domain event as the Firestore transaction.
 */
export async function deleteVehicleDoor(
  db: D1Db,
  args: DeleteVehicleDoorArgs
): Promise<DeleteVehicleOutcome> {
  const now = args.now ?? Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/vehicles/delete-refund',
      actorUid: args.actorUid || null,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') return { status: 'duplicate' };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  const canonicalVehicleId = normalizePlateRaw(args.vehicleId) || args.vehicleId;
  const garageDoc = await getGarageDoc(db, args.garageId);
  let vehicleDoc = await getVehicleDoc(db, args.garageId, args.vehicleId);
  if (!vehicleDoc && canonicalVehicleId !== args.vehicleId) {
    const altDoc = await getVehicleDoc(db, args.garageId, canonicalVehicleId);
    if (altDoc) vehicleDoc = altDoc;
  }
  const today = getCairoDateKey(new Date(now));

  if (!garageDoc) return { status: 'rejected', error: 'GARAGE_NOT_FOUND' };
  if (!vehicleDoc) return { status: 'rejected', error: 'VEHICLE_NOT_FOUND' };
  if (!canMutateGarageOwnedData({ isDeleting: garageDoc.isDeleting })) {
    return { status: 'rejected', error: 'GARAGE_DELETION_IN_PROGRESS' };
  }

  const garageData: Row = garageDoc;
  const vehicleData: Row = vehicleDoc;
  const resolvedStaffName = args.staffName || (args.actorRole === 'admin' ? '\u0645\u062f\u064a\u0631 \u0627\u0644\u0646\u0638\u0627\u0645' : (args.actorRole === 'garage' ? (garageData.name || '\u0645\u062f\u064a\u0631 \u0627\u0644\u062c\u0631\u0627\u062c') : '\u0645\u0633\u062a\u062e\u062f\u0645'));
  if (!args.actorEntityId || vehicleData.enteredByEntityId !== args.actorEntityId || vehicleData.enteredByRole !== args.actorRole) {
    return {
      status: 'rejected',
      error: 'CORRECTION_FORBIDDEN: Only the account that entered the vehicle can correct or delete it'
    };
  }

  let enteredToday = false;
  if (vehicleData.status === 'inside' && vehicleData.entryTime) {
    const entryMs = vehicleData.entryTime instanceof Date ? vehicleData.entryTime.getTime() : Number(vehicleData.entryTime);
    if (Number.isFinite(entryMs)) {
      enteredToday = getCairoDateKey(new Date(entryMs)) === today;
    }
  }

  await deleteVehicle(db, args.garageId, String(vehicleData.id));

  await runStmt(
    db,
    `UPDATE garages SET
       carsInside = CASE WHEN ? = 1 THEN MAX(0, COALESCE(carsInside, 0) - 1) ELSE carsInside END,
       todayCount = CASE WHEN ? = 1 THEN MAX(0, COALESCE(todayCount, 0) - 1) ELSE todayCount END,
       updatedAt = ?
     WHERE id = ?`,
    vehicleData.status === 'inside' ? 1 : 0,
    enteredToday ? 1 : 0,
    now,
    args.garageId
  );

  const statsRow = await firstRow(
    db, 'SELECT count FROM daily_stats WHERE garageId = ? AND dateId = ?', args.garageId, today
  );
  if (statsRow && enteredToday && Number(statsRow.count ?? 0) > 0) {
    await runStmt(
      db,
      'UPDATE daily_stats SET count = COALESCE(count, 0) - 1 WHERE garageId = ? AND dateId = ?',
      args.garageId, today
    );
  }

  const maintainedGarageDelta: Record<string, number> = {};
  if (vehicleData.status === 'inside') maintainedGarageDelta.carsInside = -1;
  await bumpMaintainedGarageDelta(db, args.garageId, maintainedGarageDelta, {
    name: garageData.name || '',
    balanceExpiry: garageData.balanceExpiry || null,
    isTrial: Boolean(garageData.isTrial),
    dailyCapacity: Number(garageData.dailyCapacity || 0),
    hourlyRate: Number(garageData.hourlyRate || 0)
  }, now);
  const maintainedDailyDelta: Record<string, number> = {};
  if (enteredToday) maintainedDailyDelta.todayEntries = -1;
  await bumpMaintainedGarageDailyDelta(db, args.garageId, today, maintainedDailyDelta, now);

  const activityEntry = buildActivityLogEntry({
    garageId: args.garageId,
    garageName: garageData.name || '',
    staffId: args.actorUid || vehicleData.staffId || null,
    staffName: resolvedStaffName,
    actionType: 'delete_refund',
    plateNumber: `\u0645\u0633\u062d \u0644\u0648\u062d\u0629: ${vehicleData.plateNumber || args.vehicleId}`,
    timestamp: new Date(now),
    amount: 0
  });
  await insertActivityLog(db, {
    id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    garageId: args.garageId,
    actionType: 'delete_refund',
    actorUid: args.actorUid || null,
    actorRole: args.actorRole || null,
    timestamp: now,
    expireAt: activityEntry.expireAt instanceof Date ? activityEntry.expireAt.getTime() : Number(activityEntry.expireAt),
    payload: {
      garageName: activityEntry.garageName,
      staffId: activityEntry.staffId,
      staffName: activityEntry.staffName,
      plateNumber: activityEntry.plateNumber,
      amount: activityEntry.amount
    }
  });

  await insertDomainEventD1(db, {
    garageId: args.garageId,
    aggregateType: 'vehicle',
    aggregateId: args.vehicleId,
    eventType: 'vehicle_deleted',
    actorUid: args.actorUid || 'system',
    actorRole: args.actorRole || 'system',
    idempotencyKey: args.idempotencyKey || undefined,
    payload: {
      plateNumber: vehicleData.plateNumber || args.vehicleId,
      plateNumberRaw: vehicleData.plateNumberRaw || args.vehicleId,
      refundAmount: 0,
      accountingDate: today,
      accountingPolicy: 'refund_on_refund_date',
      originalCheckoutAt: vehicleData.exitTime instanceof Date ? vehicleData.exitTime.toISOString() : (vehicleData.exitTime || null),
      previousStatus: vehicleData.status,
      previousCost: Number(vehicleData.totalCost || 0),
      enteredToday,
      staffId: args.actorUid || null,
      staffName: resolvedStaffName,
      operationId: createOperationId(args.garageId, args.idempotencyKey || undefined),
      operationVersion: nextOperationVersion(vehicleData.operationVersion)
    }
  });

  if (claimId) {
    await saveIdempotencyResult(db, claimId, { success: true });
  }
  return { status: 'deleted' };
}

export interface ChangeVehicleTypeDoorArgs {
  garageId: string;
  vehicleId: string;
  type: string;
  actorUid: string;
  actorRole: string;
  actorEntityId: string | null;
  staffName?: string | null;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  now?: number;
}

export type ChangeVehicleTypeOutcome =
  | { status: 'duplicate' }
  | { status: 'reuse-error' }
  | { status: 'rejected'; error: string }
  | { status: 'changed' };

/**
 * POST /api/vehicles/change-type under D1. The type only defines the tariff
 * applied at checkout, so NO counters move; the original entryTime is
 * deliberately preserved. Same entrant-only authority model as delete
 * (no role bypass, legacy records fail closed) and the same idempotency
 * contract.
 */
export async function changeVehicleTypeDoor(
  db: D1Db,
  args: ChangeVehicleTypeDoorArgs
): Promise<ChangeVehicleTypeOutcome> {
  const now = args.now ?? Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/vehicles/change-type',
      actorUid: args.actorUid || null,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') return { status: 'duplicate' };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  const canonicalVehicleId = normalizePlateRaw(args.vehicleId) || args.vehicleId;
  const garageDoc = await getGarageDoc(db, args.garageId);
  let vehicleDoc = await getVehicleDoc(db, args.garageId, args.vehicleId);
  if (!vehicleDoc && canonicalVehicleId !== args.vehicleId) {
    const altDoc = await getVehicleDoc(db, args.garageId, canonicalVehicleId);
    if (altDoc) vehicleDoc = altDoc;
  }

  if (!garageDoc) return { status: 'rejected', error: 'GARAGE_NOT_FOUND' };
  if (!vehicleDoc) return { status: 'rejected', error: 'VEHICLE_NOT_FOUND' };
  if (!canMutateGarageOwnedData({ isDeleting: garageDoc.isDeleting })) {
    return { status: 'rejected', error: 'GARAGE_DELETION_IN_PROGRESS' };
  }

  const garageData: Row = garageDoc;
  const vehicleData: Row = vehicleDoc;
  if (!args.actorEntityId || vehicleData.enteredByEntityId !== args.actorEntityId || vehicleData.enteredByRole !== args.actorRole) {
    return {
      status: 'rejected',
      error: 'CORRECTION_FORBIDDEN: Only the account that entered the vehicle can correct it'
    };
  }

  if (vehicleData.status !== 'inside') {
    return { status: 'rejected', error: 'VEHICLE_ALREADY_OUTSIDE' };
  }

  const previousType = vehicleData.type === 'overnight' ? 'overnight' : 'hourly';

  // Idempotent no-op: same type requested twice \u2014 nothing to write.
  if (previousType !== args.type) {
    const operationVersion = nextOperationVersion(vehicleData.operationVersion);
    await upsertVehicle(db, args.garageId, String(vehicleData.id), {
      type: args.type,
      operationVersion
    });

    const resolvedStaffName = args.staffName || (args.actorRole === 'admin' ? '\u0645\u062f\u064a\u0631 \u0627\u0644\u0646\u0638\u0627\u0645' : (garageData.name || '\u0645\u062f\u064a\u0631 \u0627\u0644\u062c\u0631\u0627\u062c'));

    const activityEntry = buildActivityLogEntry({
      garageId: args.garageId,
      garageName: garageData.name || '',
      staffId: args.actorUid || null,
      staffName: resolvedStaffName,
      actionType: 'entry_type_change',
      plateNumber: vehicleData.plateNumber || args.vehicleId,
      previousType,
      newType: args.type,
      timestamp: new Date(now),
      amount: 0
    });
    await insertActivityLog(db, {
      id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      garageId: args.garageId,
      actionType: 'entry_type_change',
      actorUid: args.actorUid || null,
      actorRole: args.actorRole || null,
      timestamp: now,
      expireAt: activityEntry.expireAt instanceof Date ? activityEntry.expireAt.getTime() : Number(activityEntry.expireAt),
      payload: {
        garageName: activityEntry.garageName,
        staffId: activityEntry.staffId,
        staffName: activityEntry.staffName,
        plateNumber: activityEntry.plateNumber,
        previousType: activityEntry.previousType,
        newType: activityEntry.newType,
        amount: activityEntry.amount
      }
    });

    await insertDomainEventD1(db, {
      garageId: args.garageId,
      aggregateType: 'vehicle',
      aggregateId: args.vehicleId,
      eventType: 'vehicle_type_changed',
      actorUid: args.actorUid || 'system',
      actorRole: args.actorRole || 'system',
      idempotencyKey: args.idempotencyKey || undefined,
      payload: {
        plateNumber: vehicleData.plateNumber || args.vehicleId,
        plateNumberRaw: vehicleData.plateNumberRaw || args.vehicleId,
        previousType,
        newType: args.type,
        entryTime: vehicleData.entryTime instanceof Date ? vehicleData.entryTime.toISOString() : (vehicleData.entryTime || null),
        staffId: args.actorUid || null,
        staffName: resolvedStaffName,
        operationId: createOperationId(args.garageId, args.idempotencyKey || undefined),
        operationVersion
      }
    });
  }

  if (claimId) {
    await saveIdempotencyResult(db, claimId, { success: true });
  }
  return { status: 'changed' };
}
