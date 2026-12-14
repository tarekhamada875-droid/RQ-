/**
 * Vehicle write doors — D1 counterparts of the /api/vehicles/* money routes
 * (Phase 3 PR 8). Same contracts as server/vehicleRoutes/: the pure domain
 * decision helpers (decideVehicleCheckIn) and the prepaid-credit ledger
 * domain are reused as-is, the debit is a guarded conditional UPDATE
 * (credits can never go negative — the SQL trigger backs the domain check),
 * and daily_stats / maintained summaries / idempotency records are written
 * in the same logical step.
 */
import { firstRow, runStmt, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import { getVehicleDoc, upsertVehicleStmt, deleteVehicle, deleteVehicleStmt } from '../repos/vehicles';
import { getGarageDoc, applyCheckInCountersStmt, applyCheckOutCountersStmt, debitCreditsStmt } from '../repos/garages';
import { lookupSubscriberByPlate } from '../repos/subscribers';
import { insertLedgerEntryStmt, findDebitLedgerEntryByKey, type CreditLedgerEntry } from '../repos/creditLedger';
import { insertActivityLog } from '../repos/activityLogs';
import { claimIdempotencyRecord, saveIdempotencyResult, saveIdempotencyResultStmt, deleteStaleIdempotencyClaim, idempotencyRecordId } from '../repos/idempotency';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import { bumpMaintainedGarageDailyDelta, bumpMaintainedGarageDailyDeltaStmt } from './subscriberWrites';
import { garageDocumentToCheckInState, vehicleDocumentToCheckInState } from '../../adapters/vehicleCheckInAdapter';
import { decideVehicleCheckIn } from '../../../shared/domain/vehicleCheckIn';
import { decideVehicleCheckOut } from '../../../shared/domain/vehicleCheckOut';
import { garageDocumentToCheckOutState, vehicleDocumentToCheckOutState } from '../../adapters/vehicleCheckOutAdapter';
import { calculateVehicleCost } from '../../../shared/domain/vehicleCost';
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
function bumpMaintainedGarageDeltaStmt(
  db: D1Db,
  garageId: string,
  delta: Record<string, number>,
  metadata: Record<string, unknown>,
  now = Date.now()
): D1PreparedStatement {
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
  return db
    .prepare(
      `INSERT INTO maintained_summary
       (garageId, docId, schemaVersion, garageIdValue, ${metadataColumns.join(', ')}${deltaInsert}, updatedAt)
     VALUES (?, ?, ?, ?, ${metadataColumns.map(() => '?').join(', ')}${deltaValues}, ?)
     ON CONFLICT (garageId, docId) DO UPDATE SET
       schemaVersion = excluded.schemaVersion,
       garageIdValue = COALESCE(excluded.garageIdValue, garageIdValue),
       ${metadataColumns.map((column) => `${column} = COALESCE(excluded.${column}, ${column})`).join(', ')}${deltaUpdate},
       updatedAt = excluded.updatedAt`
    )
    .bind(...params);
}

async function bumpMaintainedGarageDelta(
  db: D1Db,
  garageId: string,
  delta: Record<string, number>,
  metadata: Record<string, unknown>,
  now = Date.now()
): Promise<void> {
  await bumpMaintainedGarageDeltaStmt(db, garageId, delta, metadata, now).run();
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
 * POST /api/vehicles/check-in under D1. Read-validate-decide upstream
 * (idempotency probe, garage/vehicle/subscriber reads, the pure decision),
 * then ONE atomic D1 batch commits everything: the guarded prepaid debit
 * (the non-negative trigger RAISEs and rolls the whole batch back on
 * insufficient credits), the ledger entry, the vehicle, garage counters,
 * daily_stats, maintained summaries, and the idempotency result.
 *
 * Owner bug report 2026-12-14: the pre-batch door wrote each statement
 * sequentially, so an interrupted attempt could leave a car inside without
 * its debit (or a debit without the car), and the retry hit a stale
 * idempotency claim whose empty cached result made the route answer
 * success:{} — the client then showed the car inside with no balance
 * change, and the NEXT check-in appeared to deduct both at once.
 */
export async function checkInVehicleDoor(
  db: D1Db,
  args: CheckInVehicleDoorArgs
): Promise<CheckInVehicleOutcome> {
  let outcome = await runCheckInDoor(db, args, { skipCreditDebit: false, priorLedgerEntry: null });
  // One self-heal pass is enough: the re-run either completes (its result
  // is saved) or rejects — a second stale claim would mean a concurrent
  // request re-claimed the key between our delete and re-claim, and that
  // request owns the outcome now.
  if (outcome.status === 'stale-claim') {
    await deleteStaleIdempotencyClaim(
      db,
      idempotencyRecordId(args.idempotencyKey as string, '/api/vehicles/check-in', args.actorUid || undefined)
    );
    const priorLedgerEntry = await findDebitLedgerEntryByKey(
      db, args.garageId, args.idempotencyKey as string, 'regular_vehicle_entry'
    );
    const retried = await runCheckInDoor(db, args, { skipCreditDebit: priorLedgerEntry !== null, priorLedgerEntry });
    outcome = retried.status === 'stale-claim'
      ? { status: 'rejected', error: 'CHECK_IN_CLAIM_CONFLICT', conflictVehicle: null }
      : retried;
  }
  return outcome;
}

interface CheckInDoorRunOptions {
  skipCreditDebit: boolean;
  priorLedgerEntry: CreditLedgerEntry | null;
}

async function runCheckInDoor(
  db: D1Db,
  args: CheckInVehicleDoorArgs,
  opts: CheckInDoorRunOptions
): Promise<CheckInVehicleOutcome | { status: 'stale-claim' }> {
  const now = args.now ?? Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/vehicles/check-in',
      actorUid: args.actorUid || null,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') {
      // A completed attempt always saved its resultJson; a NULL result
      // means the attempt was interrupted mid-flight — self-heal upstream.
      if (claim.cachedResult === null || claim.cachedResult === undefined) return { status: 'stale-claim' };
      return { status: 'duplicate', cachedResult: claim.cachedResult };
    }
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
  let debitLedgerStmt: D1PreparedStatement | null = null;
  let debitBalanceStmt: D1PreparedStatement | null = null;
  if (prepaidCreditsEnabled && !isSubscriberAuthoritative) {
    if (opts.skipCreditDebit && opts.priorLedgerEntry) {
      // The interrupted attempt already committed the debit (its ledger row
      // is the receipt). The fresh garage read above already reflects that
      // debit — adopt it, never debit twice for one intent.
      const prior = opts.priorLedgerEntry;
      creditDebit = {
        balance: Number(garageData.credits ?? 0),
        entry: {
          ...prior,
          entryId: prior.id,
          amount: Number(prior.amount),
        } as unknown as Row & { entryId: string; amount: number },
      };
    } else {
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
      const balanceBefore = validated.value.entry.balanceBefore as number;
      const balanceAfter = validated.value.entry.balanceAfter as number;
      const materialized = materializeCreditLedgerEntry({
        ...validated.value.entry,
        balanceBefore,
        balanceAfter,
      });
      if (materialized.ok === false) {
        return { status: 'rejected', error: materialized.error, conflictVehicle: null };
      }
      creditDebit = { ...validated.value, balance: balanceAfter, entry: materialized.value as unknown as Row & { entryId: string; amount: number } };
      debitBalanceStmt = debitCreditsStmt(db, args.garageId, creditDebit.entry.amount, now);
      debitLedgerStmt = insertLedgerEntryStmt(db, {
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
  }

  // Deterministic post-write counters (check-out pattern): the batch cannot
  // answer mid-batch reads, and the SQL arithmetic in the counters statement
  // keeps concurrent check-ins correct regardless.
  const carsInsideAfter = Math.max(0, Number(garageData.carsInside ?? 0) + 1);
  const dailyCountAfter = isNewDay ? 1 : Number(garageData.todayCount ?? 0) + 1;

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
    carsInside: carsInsideAfter,
    dailyCount: dailyCountAfter,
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

  const statsRow = await firstRow(
    db, 'SELECT count FROM daily_stats WHERE garageId = ? AND dateId = ?', args.garageId, args.today
  );
  const dailyStatsStmt = statsRow
    ? db.prepare(
        'UPDATE daily_stats SET count = COALESCE(count, 0) + 1 WHERE garageId = ? AND dateId = ?'
      ).bind(args.garageId, args.today)
    : db.prepare(
        `INSERT INTO daily_stats (garageId, dateId, count, limitValue, revenue, reportAggregateVersion, reportJson, createdAt)
         VALUES (?, ?, 1, 0, 0, 1, ?, ?)`,
      ).bind(args.garageId, args.today, JSON.stringify(emptyDailyReportAggregate()), now);

  // One atomic D1 batch: an interrupted attempt now commits nothing (the
  // claim upstream is the only standalone write, and it self-heals), and a
  // lost insufficient-credits race aborts the whole batch via the
  // trg_garages_credits_non_negative trigger — no car ever lands inside
  // without its debit.
  const tailStatements: D1PreparedStatement[] = [];
  if (debitBalanceStmt) tailStatements.push(debitBalanceStmt);
  if (debitLedgerStmt) tailStatements.push(debitLedgerStmt);
  tailStatements.push(
    upsertVehicleStmt(db, args.garageId, args.plateRaw, {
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
    }),
    applyCheckInCountersStmt(db, args.garageId, {
      today: args.today,
      isNewDay,
      carsInsideDelta: 1
    }, now),
    dailyStatsStmt,
    bumpMaintainedGarageDeltaStmt(db, args.garageId, { carsInside: 1 }, {
      name: garageData.name || '',
      balanceExpiry: garageData.balanceExpiry || null,
      isTrial: Boolean(garageData.isTrial),
      dailyCapacity: Number(garageData.dailyCapacity || 0),
      hourlyRate: Number(garageData.hourlyRate || 0)
    }, now),
    bumpMaintainedGarageDailyDeltaStmt(db, args.garageId, args.today, { todayEntries: 1 }, now)
  );
  if (claimId) {
    tailStatements.push(saveIdempotencyResultStmt(db, claimId, resultData));
  }
  try {
    await db.batch(tailStatements);
  } catch (error) {
    if (error instanceof Error && error.message.includes('D1_GUARD_INSUFFICIENT_CREDITS')) {
      return { status: 'rejected', error: 'INSUFFICIENT_CREDITS', conflictVehicle: null };
    }
    throw error;
  }

  return { status: 'checked-in', resultData };
}

export interface CheckOutVehicleDoorArgs {
  garageId: string;
  vehicleId: string;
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
  const decision = decideVehicleCheckOut({ today, cost }, checkOutGarage, checkOutVehicle);
  if (decision.ok === false) return { status: 'rejected', error: decision.error };
  const { cost: finalDecisionCost, isNewDay } = decision.value;

  const updatedGarageState = {
    totalRevenue: addMoneyRounded(garageData.totalRevenue, finalDecisionCost),
    totalVehiclesOut: Number(garageData.totalVehiclesOut || 0) + 1,
    todayRevenue: isNewDay ? finalDecisionCost : addMoneyRounded(garageData.todayRevenue, finalDecisionCost),
    todayCount: isNewDay ? 0 : (garageData.todayCount || 0),
    lastTransactionDate: today,
    carsInside: Math.max(0, Number(garageData.carsInside || 0) - 1)
  };
  const resultData: Row = { cost: finalDecisionCost, ...updatedGarageState };

  const vehicleType = vehicleData.type || 'hourly';
  const dailyStatsStmt = !statsRow
    ? db
        .prepare(
          `INSERT INTO daily_stats (garageId, dateId, count, limitValue, revenue, reportAggregateVersion, reportJson, createdAt)
       VALUES (?, ?, 0, NULL, ?, 1, ?, ?)`
        )
        .bind(
          args.garageId, today, finalDecisionCost,
          JSON.stringify(applyCheckoutReportDelta(undefined, { type: vehicleType, amount: finalDecisionCost })),
          now
        )
    : (() => {
        const revenue = addMoneyRounded(statsRow.revenue, finalDecisionCost);
        if (Number(statsRow.reportAggregateVersion) === 1) {
          const report = applyCheckoutReportDelta(
            statsRow.reportJson ? JSON.parse(String(statsRow.reportJson)) : undefined,
            { type: vehicleType, amount: finalDecisionCost }
          );
          return db
            .prepare('UPDATE daily_stats SET revenue = ?, reportJson = ? WHERE garageId = ? AND dateId = ?')
            .bind(revenue, JSON.stringify(report), args.garageId, today);
        }
        return db
          .prepare('UPDATE daily_stats SET revenue = ? WHERE garageId = ? AND dateId = ?')
          .bind(revenue, args.garageId, today);
      })();

  // Tail write set: every statement consumes only the reads/decision above,
  // never another write's result, so the D1 batch (one atomic implicit
  // transaction) replaces six sequential roundtrips. The idempotency claim
  // and the read-validate-decide guards upstream are unchanged.
  const tailStatements: D1PreparedStatement[] = [
    deleteVehicleStmt(db, args.garageId, String(vehicleData.id)),
    applyCheckOutCountersStmt(db, args.garageId, {
      carsInsideDelta: -1,
      todayRevenueDelta: finalDecisionCost,
      totalRevenueDelta: finalDecisionCost,
      totalAdminRevenueDelta: 0,
      totalVehiclesOutDelta: 1,
      today,
      isNewDay
    }, now),
    dailyStatsStmt,
    bumpMaintainedGarageDeltaStmt(db, args.garageId, { carsInside: -1 }, {
      name: garageData.name || '',
      balanceExpiry: garageData.balanceExpiry || null,
      isTrial: Boolean(garageData.isTrial),
      dailyCapacity: Number(garageData.dailyCapacity || 0),
      hourlyRate: Number(garageData.hourlyRate || 0)
    }, now),
    bumpMaintainedGarageDailyDeltaStmt(db, args.garageId, today, {
      todayRevenue: finalDecisionCost,
      todayExits: 1
    }, now)
  ];
  if (claimId) {
    tailStatements.push(saveIdempotencyResultStmt(db, claimId, resultData));
  }
  await db.batch(tailStatements);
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
