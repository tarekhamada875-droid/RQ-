/**
 * Subscriber write doors — D1 counterparts of the /api/subscribers/*
 * routes (Phase 3 PR 7). Same contracts as server/subscriberRoutes.ts:
 * the pure domain decision helpers (decideSubscriber*) are reused as-is,
 * the event ledger is written in the same logical step.
 */
import { andGuards, firstRow, type D1Db, type D1PreparedStatement, type D1Guard, type Row } from '../repos/rows';
import { SUBSCRIBER_DOC_SPEC, rowToDoc } from '../docShape';
import { insertSubscriberStmt, updateSubscriberFieldsStmt, deleteSubscriberStmt, lookupSubscriberByPlate } from '../repos/subscribers';
import { insertDomainEventD1Stmt } from '../repos/events';
import { getGarageDoc } from '../repos/garages';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import { canMutateGarageOwnedData } from '../../domain/authorization';
import {
  decideSubscriberAdd, decideSubscriberDelete, decideSubscriberRenew, decideSubscriberUpdate,
} from '../../domain/subscriberLifecycle';
import {
  addRequestToCommand, subscriberDocumentToState, transitionToSubscriberUpdate, updateRequestToCommand,
} from '../../adapters/subscriberLifecycleAdapter';
import { validatePlate, validateDateRange } from '../../validation';
import type { SubscriberDates } from '../../domain/subscriberLifecycle';
import {
  cleanupAtomicClaimStmt, createAtomicClaim, peekAtomicClaim, runAtomicBatch,
  type AtomicClaimArgs, type AtomicClaimOutcome,
} from './atomicWrite';

export interface SubscriberWriteActor {
  actorUid: string;
  actorRole: string;
}

export type IdempotentOutcome = AtomicClaimOutcome;

interface SubscriberClaimArgs extends AtomicClaimArgs {
  idempotencyKey: string;
}

function claimArgs(
  args: { idempotencyKey?: string | null; requestFingerprint?: string | null; actorUid: string },
  endpoint: string
): SubscriberClaimArgs | null {
  if (!args.idempotencyKey) return null;
  return {
    idempotencyKey: args.idempotencyKey,
    endpoint,
    actorUid: args.actorUid || null,
    requestFingerprint: args.requestFingerprint ?? null
  };
}

function deletionGuard(garageId: string): D1Guard {
  return {
    sql: 'NOT EXISTS (SELECT 1 FROM garages WHERE id = ? AND isDeleting = 1)',
    params: [garageId]
  };
}

function rowVersionGuard(updatedAt: unknown): D1Guard {
  return { sql: 'updatedAt IS ?', params: [updatedAt ?? null] };
}

function eventGuard(): D1Guard {
  return { sql: 'changes() = 1', params: [] };
}

async function existingClaimOutcome(
  db: D1Db,
  args: SubscriberClaimArgs | null,
  now: number
): Promise<IdempotentOutcome | null> {
  return args ? peekAtomicClaim(db, args, now) : null;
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
  args: AddSubscriberDoorArgs,
  allowRetry = true
): Promise<{ status: 'added'; id: string } | IdempotentOutcome> {
  const now = Date.now();
  const argsClaim = claimArgs(args, '/api/subscribers/add');
  const existingOutcome = await existingClaimOutcome(db, argsClaim, now);
  if (existingOutcome) return existingOutcome;

  const existing = await lookupSubscriberByPlate(db, args.garageId, { plateRaw: args.plateRaw, plateNumber: args.plateNumber });
  if (existing) throw new Error('SUBSCRIBER_ALREADY_EXISTS');
  throwDeletionFence(await getGarageDoc(db, args.garageId));

  const decision = decideSubscriberAdd(null, addRequestToCommand(args.subscriberFields, { plateNumber: args.plateNumber, plateRaw: args.plateRaw }, args.dates));
  if (decision.ok === false) throw new Error(decision.error);

  const { columns, extra } = splitSubscriberFields({
    ...args.subscriberFields,
    ...args.dates
  });
  const result = { id: args.subscriberId };
  const claim = argsClaim ? createAtomicClaim(db, argsClaim, result, now) : null;
  const primaryGuard = andGuards(
    claim?.guard,
    deletionGuard(args.garageId),
    {
      sql: 'NOT EXISTS (SELECT 1 FROM subscribers WHERE garageId = ? AND (id = ? OR plateNumberRaw = ? OR plateNumber = ?))',
      params: [args.garageId, args.subscriberId, args.plateRaw, args.plateNumber]
    }
  );
  const primary = insertSubscriberStmt(db, {
    garageId: args.garageId,
    id: args.subscriberId,
    plateNumber: args.plateNumber,
    plateNumberRaw: args.plateRaw,
    startDate: (columns.startDate as string) ?? null,
    endDate: (columns.endDate as string) ?? null,
    status: (columns.status as string) ?? null,
    createdAt: now,
    updatedAt: now,
    extra
  }, primaryGuard);
  const { statement: eventStatement, event } = insertDomainEventD1Stmt(db, {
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
  }, eventGuard());
  const statements = [
    ...(claim ? [claim.statement] : []),
    primary,
    eventStatement,
    ...(claim ? [cleanupAtomicClaimStmt(db, claim, {
      sql: 'EXISTS (SELECT 1 FROM events WHERE eventId = ?)', params: [event.eventId]
    })] : [])
  ];
  const batch = await runAtomicBatch(db, statements, argsClaim ?? undefined, now);
  if ('status' in batch) return batch;
  const primaryIndex = claim ? 1 : 0;
  if (Number(batch.results[primaryIndex]?.meta.changes ?? 0) > 0) return { status: 'added', id: args.subscriberId };
  if (argsClaim) {
    const outcome = await peekAtomicClaim(db, argsClaim, now);
    if (outcome) return outcome;
  }
  if (allowRetry) return addSubscriberDoor(db, args, false);
  throw new Error('SUBSCRIBER_ALREADY_EXISTS');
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
  | { status: 'no-op' }
  | IdempotentOutcome;

export async function renewSubscriberDoor(
  db: D1Db,
  args: RenewSubscriberDoorArgs,
  allowRetry = true
): Promise<RenewSubscriberOutcome> {
  const now = Date.now();
  const argsClaim = claimArgs(args, '/api/subscribers/renew');
  const existingOutcome = await existingClaimOutcome(db, argsClaim, now);
  if (existingOutcome) return existingOutcome;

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

  if (
    currentState.startDate === args.dates.startDate
    && currentState.endDate === args.dates.endDate
  ) {
    if (!argsClaim) return { status: 'no-op' };
    const claim = createAtomicClaim(db, argsClaim, { success: true }, now);
    const batch = await runAtomicBatch(db, [claim.statement], argsClaim, now);
    if ('status' in batch) return batch;
    const saved = await db.prepare('SELECT resultJson FROM idempotency_records WHERE id = ?').bind(claim.id).first();
    if (saved?.resultJson === claim.resultJson) return { status: 'no-op' };
    const concurrent = await peekAtomicClaim(db, argsClaim, now);
    if (concurrent) return concurrent;
    throw new Error('IDEMPOTENCY_CLAIM_INCOMPLETE');
  }

  const resultData: Row = { success: true };
  const claim = argsClaim ? createAtomicClaim(db, argsClaim, resultData, now) : null;
  const primary = updateSubscriberFieldsStmt(db, args.garageId, args.subscriberId, {
    startDate: decision.value.state?.startDate ?? args.dates.startDate,
    endDate: decision.value.state?.endDate ?? args.dates.endDate,
    updatedAt: now
  }, andGuards(claim?.guard, deletionGuard(args.garageId), rowVersionGuard(subscriberRow.updatedAt)));
  const { statement: eventStatement, event } = insertDomainEventD1Stmt(db, {
    garageId: args.garageId,
    aggregateType: 'subscriber',
    aggregateId: args.subscriberId,
    eventType: 'subscriber_renewed',
    actorUid: args.actorUid,
    actorRole: args.actorRole,
    idempotencyKey: args.idempotencyKey || undefined,
    payload: {
      startDate: args.dates.startDate,
      endDate: args.dates.endDate
    }
  }, eventGuard());
  const statements = [
    ...(claim ? [claim.statement] : []),
    primary,
    eventStatement,
    ...(claim ? [cleanupAtomicClaimStmt(db, claim, {
      sql: 'EXISTS (SELECT 1 FROM events WHERE eventId = ?)', params: [event.eventId]
    })] : [])
  ];
  const batch = await runAtomicBatch(db, statements, argsClaim ?? undefined, now);
  if ('status' in batch) return batch;
  const primaryIndex = claim ? 1 : 0;
  if (Number(batch.results[primaryIndex]?.meta.changes ?? 0) > 0) return { status: 'renewed', resultData };
  if (argsClaim) {
    const outcome = await peekAtomicClaim(db, argsClaim, now);
    if (outcome) return outcome;
  }
  if (allowRetry) return renewSubscriberDoor(db, args, false);
  throw new Error('SUBSCRIBER_NOT_FOUND');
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
  args: UpdateSubscriberDoorArgs,
  allowRetry = true
): Promise<UpdateSubscriberOutcome> {
  const now = Date.now();
  const argsClaim = claimArgs(args, '/api/subscribers/update');
  const existingOutcome = await existingClaimOutcome(db, argsClaim, now);
  if (existingOutcome) return existingOutcome;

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
  const fields: Row = { ...columns, updatedAt: now };
  if (Object.keys(extra).length > 0) {
    const existingExtra = (subscriberRow.extraJson ? JSON.parse(String(subscriberRow.extraJson)) : {}) as Row;
    fields.extraJson = { ...existingExtra, ...extra };
  }
  const claim = argsClaim ? createAtomicClaim(db, argsClaim, { success: true }, now) : null;
  const primary = updateSubscriberFieldsStmt(db, args.garageId, args.subscriberId, fields, andGuards(
    claim?.guard,
    deletionGuard(args.garageId),
    rowVersionGuard(subscriberRow.updatedAt)
  ));
  const { statement: eventStatement, event } = insertDomainEventD1Stmt(db, {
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
  }, eventGuard());
  const statements = [
    ...(claim ? [claim.statement] : []),
    primary,
    eventStatement,
    ...(claim ? [cleanupAtomicClaimStmt(db, claim, {
      sql: 'EXISTS (SELECT 1 FROM events WHERE eventId = ?)', params: [event.eventId]
    })] : [])
  ];
  const batch = await runAtomicBatch(db, statements, argsClaim ?? undefined, now);
  if ('status' in batch) return batch;
  const primaryIndex = claim ? 1 : 0;
  if (Number(batch.results[primaryIndex]?.meta.changes ?? 0) > 0) return { status: 'updated' };
  if (argsClaim) {
    const outcome = await peekAtomicClaim(db, argsClaim, now);
    if (outcome) return outcome;
  }
  if (allowRetry) return updateSubscriberDoor(db, args, false);
  throw new Error('SUBSCRIBER_NOT_FOUND');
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
  args: DeleteSubscriberDoorArgs,
  allowRetry = true
): Promise<DeleteSubscriberOutcome> {
  const now = Date.now();
  const argsClaim = claimArgs(args, '/api/subscribers/delete');
  const existingOutcome = await existingClaimOutcome(db, argsClaim, now);
  if (existingOutcome) return existingOutcome;

  const subscriberRow = await firstRow(
    db, 'SELECT * FROM subscribers WHERE garageId = ? AND id = ?', args.garageId, args.subscriberId
  );
  if (!subscriberRow) throw new Error('SUBSCRIBER_NOT_FOUND');
  throwDeletionFence(await getGarageDoc(db, args.garageId));

  const decision = decideSubscriberDelete(subscriberDocumentToState(rowToDoc(subscriberRow, SUBSCRIBER_DOC_SPEC)));
  if (decision.ok === false) throw new Error(decision.error);

  const claim = argsClaim ? createAtomicClaim(db, argsClaim, { success: true }, now) : null;
  const primary = deleteSubscriberStmt(db, args.garageId, args.subscriberId, andGuards(
    claim?.guard,
    deletionGuard(args.garageId),
    rowVersionGuard(subscriberRow.updatedAt)
  ));
  const { statement: eventStatement, event } = insertDomainEventD1Stmt(db, {
    garageId: args.garageId,
    aggregateType: 'subscriber',
    aggregateId: args.subscriberId,
    eventType: 'subscriber_deleted',
    actorUid: args.actorUid,
    actorRole: args.actorRole,
    idempotencyKey: args.idempotencyKey || undefined,
    payload: {}
  }, eventGuard());
  const statements = [
    ...(claim ? [claim.statement] : []),
    primary,
    eventStatement,
    ...(claim ? [cleanupAtomicClaimStmt(db, claim, {
      sql: 'EXISTS (SELECT 1 FROM events WHERE eventId = ?)', params: [event.eventId]
    })] : [])
  ];
  const batch = await runAtomicBatch(db, statements, argsClaim ?? undefined, now);
  if ('status' in batch) return batch;
  const primaryIndex = claim ? 1 : 0;
  if (Number(batch.results[primaryIndex]?.meta.changes ?? 0) > 0) return { status: 'deleted' };
  if (argsClaim) {
    const outcome = await peekAtomicClaim(db, argsClaim, now);
    if (outcome) return outcome;
  }
  if (allowRetry) return deleteSubscriberDoor(db, args, false);
  throw new Error('SUBSCRIBER_NOT_FOUND');
}
