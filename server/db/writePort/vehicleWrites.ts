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
import { getVehicleDoc, upsertVehicle } from '../repos/vehicles';
import { getGarageDoc, debitCreditsGuarded, applyCheckInCounters } from '../repos/garages';
import { lookupSubscriberByPlate } from '../repos/subscribers';
import { insertLedgerEntry } from '../repos/creditLedger';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import { bumpMaintainedGarageDailyDelta } from './subscriberWrites';
import { garageDocumentToCheckInState, vehicleDocumentToCheckInState } from '../../adapters/vehicleCheckInAdapter';
import { decideVehicleCheckIn } from '../../domain/vehicleCheckIn';
import { debitRegularEntry, materializeCreditLedgerEntry } from '../../domain/prepaidCreditLedger';
import { nextOperationVersion } from '../../deltaProjection';
import { emptyDailyReportAggregate } from '../../reportAggregate';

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
  const params: unknown[] = [
    garageId, 'current', MAINTAINED_SUMMARY_VERSION, garageId,
    ...metadataColumns.map((column) => encodeMaintainedValue(metadata[column])),
    ...deltaColumns.map((column) => Number(delta[column] || 0)),
    now
  ];
  await runStmt(
    db,
    `INSERT INTO maintained_summary
       (garageId, docId, schemaVersion, garageIdValue, ${metadataColumns.join(', ')}, ${deltaColumns.join(', ')}, updatedAt)
     VALUES (?, ?, ?, ?, ${metadataColumns.map(() => '?').join(', ')}, ${deltaColumns.map(() => '?').join(', ')}, ?)
     ON CONFLICT (garageId, docId) DO UPDATE SET
       schemaVersion = excluded.schemaVersion,
       garageIdValue = COALESCE(excluded.garageIdValue, garageIdValue),
       ${metadataColumns.map((column) => `${column} = COALESCE(excluded.${column}, ${column})`).join(', ')},
       ${deltaColumns.map((column) => `${column} = COALESCE(${column}, 0) + excluded.${column}`).join(', ')},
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
