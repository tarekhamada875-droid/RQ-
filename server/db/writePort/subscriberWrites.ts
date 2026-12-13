/**
 * Subscriber write doors — D1 counterparts of the /api/subscribers/*
 * routes (Phase 3 PR 7). Same contracts as server/subscriberRoutes.ts:
 * the pure domain decision helpers (decideSubscriber*) are reused as-is,
 * the renewal debit goes through the guarded credit debit + deterministic
 * ledger entry, and daily_stats / maintained summaries / the event ledger
 * are all written in the same logical step.
 */
import { firstRow, runStmt, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import { SUBSCRIBER_DOC_SPEC, rowToDoc } from '../docShape';
import { insertSubscriber, updateSubscriberFields, deleteSubscriber, lookupSubscriberByPlate } from '../repos/subscribers';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { insertLedgerEntry } from '../repos/creditLedger';
import { insertDomainEventD1 } from '../repos/events';
import { getGarageDoc } from '../repos/garages';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import { canMutateGarageOwnedData } from '../../domain/authorization';
import {
  decideSubscriberAdd, decideSubscriberDelete, decideSubscriberRenew, decideSubscriberUpdate,
} from '../../domain/subscriberLifecycle';
import { debitSubscriberRenewal, materializeCreditLedgerEntry } from '../../domain/prepaidCreditLedger';
import {
  addRequestToCommand, subscriberDocumentToState, transitionToSubscriberUpdate, updateRequestToCommand,
} from '../../adapters/subscriberLifecycleAdapter';
import { validatePlate, validateDateRange } from '../../validation';
import { getCairoDateKey } from '../../projections';
import { addMoneyRounded } from '../../money';
import { emptyDailyReportAggregate } from '../../reportAggregate';
import type { SubscriberDates } from '../../domain/subscriberLifecycle';

export interface SubscriberWriteActor {
  actorUid: string;
  actorRole: string;
}

export type IdempotentOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' };

async function claimWrite(
  db: D1Db,
  args: { idempotencyKey?: string | null; requestFingerprint?: string | null; actorUid: string },
  endpoint: string
): Promise<IdempotentOutcome | { status: 'claimed'; id: string | null }> {
  if (!args.idempotencyKey) return { status: 'claimed', id: null };
  const claim = await claimIdempotencyRecord(db, {
    idempotencyKey: args.idempotencyKey,
    endpoint,
    actorUid: args.actorUid || null,
    requestFingerprint: args.requestFingerprint ?? null
  });
  if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
  if (claim.status === 'reuse-error') return { status: 'reuse-error' };
  return { status: 'claimed', id: claim.id };
}

/** Mirrors writeMaintainedGarageDailyDelta's FieldValue.increment upsert. */
export function bumpMaintainedGarageDailyDeltaStmt(
  db: D1Db,
  garageId: string,
  dateId: string,
  delta: Record<string, number>,
  now = Date.now()
): D1PreparedStatement {
  const docId = `daily_${dateId}`;
  const deltaColumns = Object.keys(delta);
  const numeric = deltaColumns.map((column) => Number(delta[column] || 0));
  const deltaInsert = deltaColumns.length > 0 ? `, ${deltaColumns.join(', ')}` : '';
  const deltaValues = deltaColumns.length > 0 ? `, ${deltaColumns.map(() => '?').join(', ')}` : '';
  const updateSets = [
    ...deltaColumns.map((column) => `${column} = COALESCE(${column}, 0) + excluded.${column}`),
    'updatedAt = excluded.updatedAt'
  ].join(', ');
  return db
    .prepare(
      `INSERT INTO maintained_summary (garageId, docId, schemaVersion, garageIdValue, dateId${deltaInsert}, updatedAt)
     VALUES (?, ?, ?, ?, ?${deltaValues}, ?)
     ON CONFLICT (garageId, docId) DO UPDATE SET ${updateSets}`
    )
    .bind(
      garageId,
      docId,
      MAINTAINED_SUMMARY_VERSION,
      garageId,
      dateId,
      ...numeric,
      now
    );
}

export async function bumpMaintainedGarageDailyDelta(
  db: D1Db,
  garageId: string,
  dateId: string,
  delta: Record<string, number>,
  now = Date.now()
): Promise<void> {
  await bumpMaintainedGarageDailyDeltaStmt(db, garageId, dateId, delta, now).run();
}

function throwDeletionFence(garageDoc: Row | null): void {
  if (garageDoc && !canMutateGarageOwnedData(garageDoc)) {
    throw new Error('GARAGE_DELETION_IN_PROGRESS');
  }
}

function splitSubscriberFields(fields: Row): { columns: Row; extra: Row } {
  const columns: Row = {};
  const extra: Row = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'garageId' || key === 'id') continue;
    if (['plateNumber', 'plateNumberRaw', 'startDate', 'endDate', 'status'].includes(key)) {
      columns[key] = value;
    } else {
      extra[key] = value;
    }
  }
  return { columns, extra };
}

export interface AddSubscriberDoorArgs extends SubscriberWriteActor {
  garageId: string;
  subscriberId: string;
  subscriberFields: Row;
  plateNumber: string;
  plateRaw: string;
  dates: SubscriberDates;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
}

export async function addSubscriberDoor(
  db: D1Db,
  args: AddSubscriberDoorArgs
): Promise<{ status: 'added'; id: string } | IdempotentOutcome> {
  const claim = await claimWrite(db, args, '/api/subscribers/add');
  if (claim.status === 'duplicate') return claim;
  if (claim.status === 'reuse-error') return claim;

  const existing = await lookupSubscriberByPlate(db, args.garageId, { plateRaw: args.plateRaw, plateNumber: args.plateNumber });
  if (existing) throw new Error('SUBSCRIBER_ALREADY_EXISTS');
  throwDeletionFence(await getGarageDoc(db, args.garageId));

  const decision = decideSubscriberAdd(null, addRequestToCommand(args.subscriberFields, { plateNumber: args.plateNumber, plateRaw: args.plateRaw }, args.dates));
  if (decision.ok === false) throw new Error(decision.error);

  const { columns, extra } = splitSubscriberFields({
    ...args.subscriberFields,
    ...args.dates
  });
  await insertSubscriber(db, {
    garageId: args.garageId,
    id: args.subscriberId,
    plateNumber: args.plateNumber,
    plateNumberRaw: args.plateRaw,
    startDate: (columns.startDate as string) ?? null,
    endDate: (columns.endDate as string) ?? null,
    status: (columns.status as string) ?? null,
    createdAt: Date.now(),
    extra
  });

  await insertDomainEventD1(db, {
    garageId: args.garageId,
    aggregateType: 'subscriber',
    aggregateId: args.subscriberId,
    eventType: 'subscriber_created',
    actorUid: args.actorUid,
    actorRole: args.actorRole,
    idempotencyKey: args.idempotencyKey || undefined,
    payload: {
      plateNumber: args.plateNumber,
      plateNumberRaw: args.plateRaw,
      startDate: args.dates.startDate,
      endDate: args.dates.endDate
    }
  });

  if (claim.status === 'claimed' && claim.id) {
    await saveIdempotencyResult(db, claim.id, { id: args.subscriberId });
  }
  return { status: 'added', id: args.subscriberId };
}

export interface RenewSubscriberDoorArgs extends SubscriberWriteActor {
  garageId: string;
  subscriberId: string;
  dates: SubscriberDates;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
}

export type RenewSubscriberOutcome =
  | { status: 'renewed'; resultData: Row }
  | { status: 'no-op'; credits: number }
  | IdempotentOutcome;

export async function renewSubscriberDoor(
  db: D1Db,
  args: RenewSubscriberDoorArgs
): Promise<RenewSubscriberOutcome> {
  const claim = await claimWrite(db, args, '/api/subscribers/renew');
  if (claim.status === 'duplicate') return claim;
  if (claim.status === 'reuse-error') return claim;

  const garageDoc = await getGarageDoc(db, args.garageId);
  throwDeletionFence(garageDoc);

  const subscriberRow = await firstRow(
    db, 'SELECT * FROM subscribers WHERE garageId = ? AND id = ?', args.garageId, args.subscriberId
  );
  if (!subscriberRow) throw new Error('SUBSCRIBER_NOT_FOUND');
  const currentDoc = rowToDoc(subscriberRow, SUBSCRIBER_DOC_SPEC);
  const currentState = subscriberDocumentToState(currentDoc);
  const decision = decideSubscriberRenew(currentState, args.dates);
  if (decision.ok === false) throw new Error(decision.error);

  const garageData: Row = garageDoc || {};
  const prepaidCreditsEnabled = garageData.billingModel === 'prepaid_credits' || typeof garageData.credits === 'number';

  if (
    prepaidCreditsEnabled
    && currentState.startDate === args.dates.startDate
    && currentState.endDate === args.dates.endDate
  ) {
    return { status: 'no-op', credits: Number(garageData.credits ?? 0) };
  }

  let creditDebit: { balance: number; entry: Row & { entryId: string; amount: number } } | null = null;
  if (prepaidCreditsEnabled) {
    const renewalKey = args.idempotencyKey || `subscriber-renewal:${args.subscriberId}:${args.dates.startDate}:${args.dates.endDate}`;
    const creditResult = debitSubscriberRenewal({
      balance: Number(garageData.credits ?? 0),
      amount: 1,
      garageId: args.garageId,
      actorUid: args.actorUid,
      actorRole: args.actorRole,
      reason: 'monthly_subscriber_renewal',
      occurredAt: new Date().toISOString(),
      idempotencyKey: renewalKey,
    });
    if (creditResult.ok === false) throw new Error(creditResult.error);
    const materialized = materializeCreditLedgerEntry(creditResult.value.entry);
    if (materialized.ok === false) throw new Error(materialized.error);
    creditDebit = { ...creditResult.value, entry: materialized.value as unknown as Row & { entryId: string; amount: number } };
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

    const todayKey = getCairoDateKey(new Date());
    const isNewRevenueDay = garageData.lastTransactionDate !== todayKey;
    await runStmt(
      db,
      'UPDATE garages SET credits = ?, totalRevenue = ?, todayRevenue = ?, lastTransactionDate = ? WHERE id = ?',
      creditDebit.balance,
      addMoneyRounded(garageData.totalRevenue as number, creditDebit.entry.amount),
      isNewRevenueDay ? creditDebit.entry.amount : addMoneyRounded(garageData.todayRevenue as number, creditDebit.entry.amount),
      todayKey,
      args.garageId
    );

    const statsRow = await firstRow(
      db, 'SELECT revenue FROM daily_stats WHERE garageId = ? AND dateId = ?', args.garageId, todayKey
    );
    if (!statsRow) {
      await runStmt(
        db,
        `INSERT INTO daily_stats (garageId, dateId, count, revenue, reportAggregateVersion, reportJson, createdAt)
         VALUES (?, ?, 0, ?, 1, ?, ?)`,
        args.garageId, todayKey, creditDebit.entry.amount, JSON.stringify(emptyDailyReportAggregate()), Date.now()
      );
    } else {
      await runStmt(
        db,
        'UPDATE daily_stats SET revenue = ? WHERE garageId = ? AND dateId = ?',
        addMoneyRounded(Number(statsRow.revenue ?? 0), creditDebit.entry.amount), args.garageId, todayKey
      );
    }
    await bumpMaintainedGarageDailyDelta(db, args.garageId, todayKey, { todayRevenue: creditDebit.entry.amount });
  }

  await runStmt(
    db,
    'UPDATE subscribers SET startDate = ?, endDate = ? WHERE garageId = ? AND id = ?',
    decision.value.state?.startDate ?? args.dates.startDate,
    decision.value.state?.endDate ?? args.dates.endDate,
    args.garageId,
    args.subscriberId
  );

  await insertDomainEventD1(db, {
    garageId: args.garageId,
    aggregateType: 'subscriber',
    aggregateId: args.subscriberId,
    eventType: 'subscriber_renewed',
    actorUid: args.actorUid,
    actorRole: args.actorRole,
    idempotencyKey: args.idempotencyKey || undefined,
    payload: {
      startDate: args.dates.startDate,
      endDate: args.dates.endDate,
      ...(creditDebit ? {
        creditAmount: creditDebit.entry.amount,
        creditLedgerEntryId: creditDebit.entry.entryId,
        cost: creditDebit.entry.amount,
      } : {})
    }
  });

  const resultData: Row = {
    success: true,
    ...(creditDebit ? {
      credits: creditDebit.balance,
      creditDebit: {
        amount: creditDebit.entry.amount,
        ledgerEntryId: creditDebit.entry.entryId,
      },
    } : {}),
  };
  if (claim.status === 'claimed' && claim.id) {
    await saveIdempotencyResult(db, claim.id, resultData);
  }
  return { status: 'renewed', resultData };
}

export interface UpdateSubscriberDoorArgs extends SubscriberWriteActor {
  garageId: string;
  subscriberId: string;
  subscriberData: Row;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
}

export type UpdateSubscriberOutcome =
  | { status: 'updated' }
  | IdempotentOutcome;

export async function updateSubscriberDoor(
  db: D1Db,
  args: UpdateSubscriberDoorArgs
): Promise<UpdateSubscriberOutcome> {
  const claim = await claimWrite(db, args, '/api/subscribers/update');
  if (claim.status === 'duplicate') return claim;
  if (claim.status === 'reuse-error') return claim;

  const subscriberRow = await firstRow(
    db, 'SELECT * FROM subscribers WHERE garageId = ? AND id = ?', args.garageId, args.subscriberId
  );
  if (!subscriberRow) throw new Error('SUBSCRIBER_NOT_FOUND');
  const currentDoc = rowToDoc(subscriberRow, SUBSCRIBER_DOC_SPEC);
  throwDeletionFence(await getGarageDoc(db, args.garageId));

  const subscriberData = args.subscriberData;
  if (subscriberData.plateNumber !== undefined || subscriberData.plateNumberRaw !== undefined) {
    const requestedPlate = validatePlate((subscriberData.plateNumberRaw || subscriberData.plateNumber) as string);
    const currentPlate = validatePlate((currentDoc.plateNumberRaw || currentDoc.plateNumber) as string);
    if (requestedPlate.plateRaw !== currentPlate.plateRaw) {
      throw new Error('SUBSCRIBER_PLATE_IMMUTABLE');
    }
  }
  if (
    (subscriberData.startDate !== undefined && subscriberData.startDate !== currentDoc.startDate) ||
    (subscriberData.endDate !== undefined && subscriberData.endDate !== currentDoc.endDate)
  ) {
    throw new Error('SUBSCRIBER_DATES_IMMUTABLE');
  }
  const mergedData = { ...currentDoc, ...subscriberData };
  const dates = validateDateRange(mergedData.startDate as string, mergedData.endDate as string);
  const currentState = subscriberDocumentToState(currentDoc);
  const decision = decideSubscriberUpdate(currentState, updateRequestToCommand(mergedData, currentState, dates));
  if (decision.ok === false) throw new Error(decision.error);

  const update = transitionToSubscriberUpdate(decision.value);
  const { columns, extra } = splitSubscriberFields(update as unknown as Row);
  if (Object.keys(extra).length > 0) {
    const existingExtra = (subscriberRow.extraJson ? JSON.parse(String(subscriberRow.extraJson)) : {}) as Row;
    await updateSubscriberFields(db, args.garageId, args.subscriberId, {
      extraJson: { ...existingExtra, ...extra }
    });
  }
  const columnKeys = Object.keys(columns);
  if (columnKeys.length > 0) {
    await updateSubscriberFields(db, args.garageId, args.subscriberId, columns);
  }

  await insertDomainEventD1(db, {
    garageId: args.garageId,
    aggregateType: 'subscriber',
    aggregateId: args.subscriberId,
    eventType: 'subscriber_updated',
    actorUid: args.actorUid,
    actorRole: args.actorRole,
    idempotencyKey: args.idempotencyKey || undefined,
    payload: {
      startDate: dates.startDate,
      endDate: dates.endDate
    }
  });

  if (claim.status === 'claimed' && claim.id) {
    await saveIdempotencyResult(db, claim.id, { success: true });
  }
  return { status: 'updated' };
}

export interface DeleteSubscriberDoorArgs extends SubscriberWriteActor {
  garageId: string;
  subscriberId: string;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
}

export type DeleteSubscriberOutcome =
  | { status: 'deleted' }
  | IdempotentOutcome;

export async function deleteSubscriberDoor(
  db: D1Db,
  args: DeleteSubscriberDoorArgs
): Promise<DeleteSubscriberOutcome> {
  const claim = await claimWrite(db, args, '/api/subscribers/delete');
  if (claim.status === 'duplicate') return claim;
  if (claim.status === 'reuse-error') return claim;

  const subscriberRow = await firstRow(
    db, 'SELECT * FROM subscribers WHERE garageId = ? AND id = ?', args.garageId, args.subscriberId
  );
  if (!subscriberRow) throw new Error('SUBSCRIBER_NOT_FOUND');
  throwDeletionFence(await getGarageDoc(db, args.garageId));

  const decision = decideSubscriberDelete(subscriberDocumentToState(rowToDoc(subscriberRow, SUBSCRIBER_DOC_SPEC)));
  if (decision.ok === false) throw new Error(decision.error);

  await deleteSubscriber(db, args.garageId, args.subscriberId);

  await insertDomainEventD1(db, {
    garageId: args.garageId,
    aggregateType: 'subscriber',
    aggregateId: args.subscriberId,
    eventType: 'subscriber_deleted',
    actorUid: args.actorUid,
    actorRole: args.actorRole,
    idempotencyKey: args.idempotencyKey || undefined,
    payload: {}
  });

  if (claim.status === 'claimed' && claim.id) {
    await saveIdempotencyResult(db, claim.id, { success: true });
  }
  return { status: 'deleted' };
}
