/**
 * Delegate write doors — D1 counterparts of the /api/delegates/create,
 * /update and /delete routes (Phase 3 PR 7).
 *
 * Same contracts as server/delegateRoutes.ts: PIN collision and retirement
 * rules from server/db/writePort/pinRepo.ts, admin-summary counter delta
 * from server/workerMaintenance.ts, idempotency claim from
 * server/db/repos/idempotency.ts. D1 has no interactive transactions, so
 * the guarded writes run as sequential statements and the idempotency claim
 * (INSERT-ON-CONFLICT) is the duplicate guard.
 */
import { firstRow, runStmt, type D1Db, type Row } from '../repos/rows';
import { insertDelegate } from '../repos/delegates';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { saveEntityPinD1, deleteEntityPinD1 } from './pinRepo';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import type { ErrorLike } from '../../errors';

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

export async function incrementAdminSummaryDelta(db: D1Db, delta: Record<string, number>): Promise<void> {
  const now = Date.now();
  const columnDelta = Object.entries(delta).filter(([field]) => ADMIN_SUMMARY_COLUMNS.has(field));
  const extraDelta = Object.entries(delta).filter(([field]) => !ADMIN_SUMMARY_COLUMNS.has(field));
  const existing = await firstRow(db, "SELECT id FROM admin_summary WHERE id = 'global'");
  if (!existing) {
    const columns = ['schemaVersion', 'summaryScope', 'stale', 'updatedAt'];
    const values: unknown[] = [MAINTAINED_SUMMARY_VERSION, 'admin', 0, now];
    for (const [field, value] of columnDelta) {
      columns.push(field);
      values.push(Number(value || 0));
    }
    if (extraDelta.length > 0) {
      columns.push('extraJson');
      values.push(JSON.stringify(Object.fromEntries(extraDelta.map(([field, value]) => [field, Number(value || 0)]))));
    }
    await db.prepare(
      `INSERT INTO admin_summary (id, ${columns.join(', ')}) VALUES ('global', ${columns.map(() => '?').join(', ')})`
    ).bind(...values).run();
    return;
  }
  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const [field, value] of columnDelta) {
    assignments.push(`${field} = COALESCE(${field}, 0) + ?`);
    params.push(Number(value || 0));
  }
  for (const [field, value] of extraDelta) {
    assignments.push(
      `extraJson = json_set(COALESCE(extraJson, '{}'), '$.${field}', COALESCE(json_extract(extraJson, '$.${field}'), 0) + ?)`
    );
    params.push(Number(value || 0));
  }
  assignments.push('updatedAt = ?', 'schemaVersion = ?', 'summaryScope = ?');
  params.push(now, MAINTAINED_SUMMARY_VERSION, 'admin');
  await runStmt(db, `UPDATE admin_summary SET ${assignments.join(', ')} WHERE id = 'global'`, ...params);
}

export async function createDelegateDoor(db: D1Db, args: CreateDelegateArgs): Promise<CreateDelegateOutcome> {
  const now = Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/delegates/create',
      actorUid: args.actorUid ?? null,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  const delId = newEntityId();
  await saveEntityPinD1(db, 'delegates', delId, args.pin, args.pinFastSecret);
  await insertDelegate(db, {
    id: delId,
    name: args.name,
    phone: args.phone,
    status: null,
    totalCommissionEarned: 0,
    totalRechargedAmount: 0,
    createdAt: now,
    updatedAt: now
  });
  await incrementAdminSummaryDelta(db, { totalDelegates: 1 });

  const resultData = { success: true, id: delId };
  if (claimId) await saveIdempotencyResult(db, claimId, resultData);
  return { status: 'created', id: delId };
}

export type UpdateDelegateOutcome =
  | { status: 'updated' }
  | { status: 'not-found' }
  | { status: 'pin-previously-used' };

export async function updateDelegateDoor(
  db: D1Db,
  args: { id: string; name?: string; phone?: string; pin?: string | null; pinFastSecret?: string | null }
): Promise<UpdateDelegateOutcome> {
  const existing = await firstRow(db, 'SELECT id FROM delegates WHERE id = ?', args.id);
  if (!existing) return { status: 'not-found' };
  if (args.pin) {
    try {
      await saveEntityPinD1(db, 'delegates', args.id, args.pin, args.pinFastSecret);
    } catch (e: unknown) {
      if ((e as ErrorLike | null | undefined)?.message === 'PIN_PREVIOUSLY_USED') return { status: 'pin-previously-used' };
      throw e;
    }
  }
  const updates: Row = {};
  if (args.name !== undefined) updates.name = args.name;
  if (args.phone !== undefined) updates.phone = args.phone;
  const columns = Object.keys(updates);
  const assignments = columns.length > 0
    ? `${columns.map((column) => `${column} = ?`).join(', ')}, updatedAt = ?`
    : 'updatedAt = ?';
  await runStmt(
    db,
    `UPDATE delegates SET ${assignments} WHERE id = ?`,
    ...columns.map((column) => updates[column]), Date.now(), args.id
  );
  return { status: 'updated' };
}

export type DeleteDelegateOutcome =
  | { status: 'deleted' }
  | { status: 'not-found' }
  | { status: 'unsettled'; unsettledCycleTotal: number };

export async function deleteDelegateDoor(db: D1Db, id: string): Promise<DeleteDelegateOutcome> {
  const existing = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', id);
  if (!existing) return { status: 'not-found' };
  const unsettledCycleTotal = Number(existing.totalRechargedAmount ?? 0);
  if (!Number.isFinite(unsettledCycleTotal) || unsettledCycleTotal !== 0) {
    return { status: 'unsettled', unsettledCycleTotal };
  }
  await deleteEntityPinD1(db, 'delegates', id);
  await runStmt(db, 'DELETE FROM delegates WHERE id = ?', id);
  await incrementAdminSummaryDelta(db, { totalDelegates: -1 });
  return { status: 'deleted' };
}
