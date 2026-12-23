/**
 * Delegate write doors — D1 counterparts of the /api/delegates/create,
 * /update and /delete routes (Phase 3 PR 7).
 *
 * Same contracts as server/delegateRoutes.ts: PIN collision and retirement
 * rules from server/db/writePort/pinRepo.ts, admin-summary counter delta
 * from server/workerMaintenance.ts, idempotency claim from
 * server/db/repos/idempotency.ts. Each door commits its guarded writes and
 * idempotency result in one atomic D1 batch.
 */
import { andGuards, firstRow, type D1Db, type D1PreparedStatement, type D1Guard, type Row } from '../repos/rows';
import { insertDelegateStmt } from '../repos/delegates';
import { planEntityPinDeleteD1, planEntityPinSaveD1 } from './pinRepo';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import type { ErrorLike } from '../../errors';
import { cleanupAtomicClaimStmt, createAtomicClaim, peekAtomicClaim, runAtomicBatch, type AtomicClaimArgs } from './atomicWrite';

export interface CreateDelegateArgs {
  name: string;
  phone: string;
  pin: string;
  /** B1 (2026-12-10): server secret used to fingerprint the PIN for fast login. */
  pinFastSecret?: string | null;
  actorUid?: string | null;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
}

export type CreateDelegateOutcome =
  | { status: 'created'; id: string }
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' };

function newEntityId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

/**
 * Mirrors writeMaintainedAdminDelta's FieldValue.increment on
 * admin_summary/global: creates the row on first touch, then applies the
 * delta with SQL arithmetic (totalDelegates lives in extraJson — SQLite's
 * json_set keeps it an atomic counter just like a dedicated column).
 */
const ADMIN_SUMMARY_COLUMNS = new Set(['totalGarages', 'totalRevenue', 'totalAdminRevenue', 'stale']);

export function incrementAdminSummaryDeltaStmt(
  db: D1Db,
  delta: Record<string, number>,
  now = Date.now(),
  guard?: D1Guard
): D1PreparedStatement {
  const columnDelta = Object.entries(delta).filter(([field]) => ADMIN_SUMMARY_COLUMNS.has(field));
  const extraDelta = Object.entries(delta).filter(([field]) => !ADMIN_SUMMARY_COLUMNS.has(field));
  const hasStaleDelta = columnDelta.some(([field]) => field === 'stale');
  const columns = ['schemaVersion', 'summaryScope'];
  const values: unknown[] = [MAINTAINED_SUMMARY_VERSION, 'admin'];
  if (!hasStaleDelta) {
    columns.push('stale');
    values.push(0);
  }
  columns.push('updatedAt');
  values.push(now);
  for (const [field, value] of columnDelta) {
    columns.push(field);
    values.push(Number(value || 0));
  }
  if (extraDelta.length > 0) {
    columns.push('extraJson');
    values.push(JSON.stringify(Object.fromEntries(extraDelta.map(([field, value]) => [field, Number(value || 0)]))));
  }
  const assignments: string[] = [];
  const updateParams: unknown[] = [];
  for (const [field, value] of columnDelta) {
    assignments.push(`${field} = COALESCE(${field}, 0) + ?`);
    updateParams.push(Number(value || 0));
  }
  for (const [field, value] of extraDelta) {
    assignments.push(
      `extraJson = json_set(COALESCE(extraJson, '{}'), '$.${field}', COALESCE(json_extract(extraJson, '$.${field}'), 0) + ?)`
    );
    updateParams.push(Number(value || 0));
  }
  assignments.push('updatedAt = ?', 'schemaVersion = ?', 'summaryScope = ?');
  updateParams.push(now, MAINTAINED_SUMMARY_VERSION, 'admin');
  const where = guard ? ` AND ${guard.sql}` : '';
  return db.prepare(
    `INSERT INTO admin_summary (id, ${columns.join(', ')})
     SELECT 'global', ${columns.map(() => '?').join(', ')} WHERE 1 = 1${where}
     ON CONFLICT (id) DO UPDATE SET ${assignments.join(', ')}`
  ).bind(...values, ...(guard?.params ?? []), ...updateParams);
}

export async function incrementAdminSummaryDelta(db: D1Db, delta: Record<string, number>): Promise<void> {
  await incrementAdminSummaryDeltaStmt(db, delta).run();
}

function changesGuard(): D1Guard {
  return { sql: 'changes() = 1', params: [] };
}

function delegateVersionGuard(id: string, updatedAt: unknown): D1Guard {
  return {
    sql: 'EXISTS (SELECT 1 FROM delegates WHERE id = ? AND updatedAt IS ?)',
    params: [id, updatedAt ?? null]
  };
}

function delegateUnsettledGuard(id: string): D1Guard {
  return {
    sql: 'EXISTS (SELECT 1 FROM delegates WHERE id = ? AND COALESCE(totalRechargedAmount, 0) = 0)',
    params: [id]
  };
}

export async function peekCreateDelegateOutcome(
  db: D1Db,
  args: CreateDelegateArgs
): Promise<{ status: 'duplicate'; cachedResult: unknown } | { status: 'reuse-error' } | null> {
  if (!args.idempotencyKey) return null;
  return peekAtomicClaim(db, {
    idempotencyKey: args.idempotencyKey,
    endpoint: '/api/delegates/create',
    actorUid: args.actorUid ?? null,
    requestFingerprint: args.requestFingerprint ?? null
  });
}

export async function createDelegateDoor(
  db: D1Db,
  args: CreateDelegateArgs,
  allowRetry = true
): Promise<CreateDelegateOutcome> {
  const now = Date.now();
  const claimArgs: AtomicClaimArgs | null = args.idempotencyKey ? {
    idempotencyKey: args.idempotencyKey,
    endpoint: '/api/delegates/create',
    actorUid: args.actorUid ?? null,
    requestFingerprint: args.requestFingerprint ?? null
  } : null;
  if (claimArgs) {
    const existing = await peekAtomicClaim(db, claimArgs, now);
    if (existing) return existing;
  }

  const delId = newEntityId();
  const resultData = { success: true, id: delId };
  const claim = claimArgs ? createAtomicClaim(db, claimArgs, resultData, now) : null;
  const delegateMarkerGuard: D1Guard = {
    sql: 'EXISTS (SELECT 1 FROM delegates WHERE id = ?)',
    params: [delId]
  };
  const creationGuard = andGuards(claim?.guard, {
    sql: 'NOT EXISTS (SELECT 1 FROM delegates WHERE id = ?)',
    params: [delId]
  });
  const pinPlan = await planEntityPinSaveD1(db, 'delegates', delId, args.pin, args.pinFastSecret, {
    now,
    guard: creationGuard,
    afterGuard: delegateMarkerGuard
  });
  const insert = insertDelegateStmt(db, {
    id: delId,
    name: args.name,
    phone: args.phone,
    status: null,
    totalCommissionEarned: 0,
    totalRechargedAmount: 0,
    createdAt: now,
    updatedAt: now
  }, andGuards(creationGuard, pinPlan.ownershipGuard));
  const adminSummary = incrementAdminSummaryDeltaStmt(db, { totalDelegates: 1 }, now, changesGuard());
  const statements = [
    ...(claim ? [claim.statement] : []),
    ...pinPlan.before,
    insert,
    adminSummary,
    ...pinPlan.after,
    ...(claim ? [cleanupAtomicClaimStmt(db, claim, delegateMarkerGuard)] : [])
  ];
  const batch = await runAtomicBatch(db, statements, claimArgs ?? undefined, now);
  if ('status' in batch) return batch;
  const primaryIndex = (claim ? 1 : 0) + pinPlan.before.length;
  if (Number(batch.results[primaryIndex]?.meta.changes ?? 0) > 0) return { status: 'created', id: delId };
  if (claimArgs) {
    const existing = await peekAtomicClaim(db, claimArgs, now);
    if (existing) return existing;
  }
  if (allowRetry) return createDelegateDoor(db, args, false);
  throw new Error('DELEGATE_CREATE_CONFLICT');
}

export type UpdateDelegateOutcome =
  | { status: 'updated' }
  | { status: 'not-found' }
  | { status: 'pin-previously-used' };

export async function updateDelegateDoor(
  db: D1Db,
  args: { id: string; name?: string; phone?: string; pin?: string | null; pinFastSecret?: string | null },
  allowRetry = true
): Promise<UpdateDelegateOutcome> {
  const existing = await firstRow(db, 'SELECT * FROM delegates WHERE id = ?', args.id);
  if (!existing) return { status: 'not-found' };
  const now = Date.now();
  const updates: Row = {};
  if (args.name !== undefined) updates.name = args.name;
  if (args.phone !== undefined) updates.phone = args.phone;
  updates.updatedAt = now;
  const columns = Object.keys(updates);
  const assignments = columns.map((column) => `${column} = ?`).join(', ');
  const versionGuard = delegateVersionGuard(args.id, existing.updatedAt);
  let pinPlan;
  if (args.pin) {
    try {
      pinPlan = await planEntityPinSaveD1(db, 'delegates', args.id, args.pin, args.pinFastSecret, {
        now,
        guard: versionGuard,
        afterGuard: changesGuard()
      });
    } catch (e: unknown) {
      if ((e as ErrorLike | null | undefined)?.message === 'PIN_PREVIOUSLY_USED') return { status: 'pin-previously-used' };
      throw e;
    }
  }
  const updateGuard = andGuards(versionGuard, pinPlan?.ownershipGuard);
  const update = db.prepare(
    `UPDATE delegates SET ${assignments} WHERE id = ? AND ${updateGuard?.sql ?? '1 = 1'}`
  ).bind(...columns.map((column) => updates[column]), args.id, ...(updateGuard?.params ?? []));
  const statements = [
    ...(pinPlan?.before ?? []),
    update,
    ...(pinPlan?.after ?? [])
  ];
  const batch = await db.batch(statements);
  const primaryIndex = pinPlan?.before.length ?? 0;
  if (Number(batch[primaryIndex]?.meta.changes ?? 0) > 0) return { status: 'updated' };
  const latest = await firstRow(db, 'SELECT id FROM delegates WHERE id = ?', args.id);
  if (!latest) return { status: 'not-found' };
  if (allowRetry) return updateDelegateDoor(db, args, false);
  throw new Error('DELEGATE_UPDATE_CONFLICT');
}

export type DeleteDelegateOutcome =
  | { status: 'deleted' }
  | { status: 'not-found' }
  | { status: 'unsettled'; unsettledCycleTotal: number };

export async function deleteDelegateDoor(
  db: D1Db,
  id: string,
  allowRetry = true
): Promise<DeleteDelegateOutcome> {
  const existing = await firstRow(db, 'SELECT * FROM delegates WHERE id = ?', id);
  if (!existing) return { status: 'not-found' };
  const unsettledCycleTotal = Number(existing.totalRechargedAmount ?? 0);
  if (!Number.isFinite(unsettledCycleTotal) || unsettledCycleTotal !== 0) {
    return { status: 'unsettled', unsettledCycleTotal };
  }
  const now = Date.now();
  const versionGuard = delegateVersionGuard(id, existing.updatedAt);
  const pinPlan = await planEntityPinDeleteD1(db, 'delegates', id, andGuards(versionGuard, delegateUnsettledGuard(id)), now);
  const deleteGuard = andGuards(
    versionGuard,
    delegateUnsettledGuard(id),
    pinPlan.hasPin ? { sql: 'NOT EXISTS (SELECT 1 FROM private_pins WHERE id = ?)', params: [id] } : null
  );
  const remove = db.prepare(`DELETE FROM delegates WHERE id = ? AND ${deleteGuard?.sql ?? '1 = 1'}`)
    .bind(id, ...(deleteGuard?.params ?? []));
  const adminSummary = incrementAdminSummaryDeltaStmt(db, { totalDelegates: -1 }, now, changesGuard());
  const batch = await db.batch([...pinPlan.statements, remove, adminSummary]);
  if (Number(batch[pinPlan.statements.length]?.meta.changes ?? 0) > 0) return { status: 'deleted' };
  const latest = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', id);
  if (!latest) return { status: 'not-found' };
  const latestUnsettled = Number(latest.totalRechargedAmount ?? 0);
  if (!Number.isFinite(latestUnsettled) || latestUnsettled !== 0) {
    return { status: 'unsettled', unsettledCycleTotal: latestUnsettled };
  }
  if (allowRetry) return deleteDelegateDoor(db, id, false);
  throw new Error('DELEGATE_DELETE_CONFLICT');
}
