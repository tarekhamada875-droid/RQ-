/**
 * Package write doors — the D1 backend of the subscription-package model
 * (owner decision 2026-12-19). Garages buy TIME, not credits.
 *
 * Money rule: the server is the single writer of package state. The phone
 * only ever learns the immutable expiry date. Activating a package extends
 * `garages.packageEndsAt` (stacking on remaining days) and records the sale.
 * Delegates earn no per-sale commission (owner decision 2026-12-17) — their
 * only earning is the per-garage spending bonus, paid into the SAME unsettled
 * accumulator the existing settlement flow already pays out.
 */
import { firstRow, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import { atomicClaimStatement, idempotencyRecordId, peekIdempotencyClaim } from '../repos/idempotency';
import { insertActivityLogStmt } from '../repos/activityLogs';
import { insertDomainEventD1Stmt } from '../repos/events';
import { packageExpiryFrom, packageDaysRemaining, parsePackageCatalogJson, type PackageDef } from '../../domain/packages';
import { buildRewardStatements } from './rewardWrites';

export async function listPackagesD1(db: D1Db): Promise<PackageDef[]> {
  const row = await firstRow(db, 'SELECT packagesJson FROM system_config WHERE id = ?', 'global');
  return parsePackageCatalogJson(row?.packagesJson);
}

export async function savePackageCatalogD1(db: D1Db, packages: PackageDef[]): Promise<void> {
  const now = Date.now();
  const existing = await firstRow(db, 'SELECT id FROM system_config WHERE id = ?', 'global');
  if (existing) {
    await db.prepare('UPDATE system_config SET packagesJson = ?, updatedAt = ? WHERE id = ?')
      .bind(JSON.stringify(packages), now, 'global').run();
    return;
  }
  await db.prepare('INSERT INTO system_config (id, packagesJson, updatedAt) VALUES (?, ?, ?)')
    .bind('global', JSON.stringify(packages), now).run();
}

export async function delegateNameOf(db: D1Db, delegateId: string): Promise<string> {
  const row = await firstRow(db, 'SELECT name FROM delegates WHERE id = ?', delegateId);
  return typeof row?.name === 'string' ? row.name : '';
}

/**
 * Audit F6: the admin activate-package route accepts a client-supplied
 * `delegateId`. A valid-format but non-existent id used to be recorded as the
 * sale's delegate anyway — the audit trail attributed the sale to a delegate
 * who does not exist. We now resolve the delegate up front and treat a
 * non-existent id as "no delegate" (delegateId null on the sale row).
 */
async function resolveDelegate(db: D1Db, delegateId: string | null | undefined): Promise<{ id: string; name: string } | null> {
  const trimmed = delegateId?.trim();
  if (!trimmed) return null;
  const name = await delegateNameOf(db, trimmed);
  if (!name) return null;
  return { id: trimmed, name };
}

interface ActivateArgs {
  garageId: string;
  packageId: string;
  delegateId?: string | null;
  actorUid: string | null;
  actorRole?: string;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
}

export type ActivatePackageOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'not-found'; error: string }
  | { status: 'ok'; resultData: Row };

/**
 * The single write path that puts days on a garage. Every sale goes through here.
 *
 * Audit F4 (lost-update on packageEndsAt): the original read-then-write let
 * two concurrent activations on the same garage both compute `newEndsAt`
 * from the same base and the second UPDATE silently overwrote the first —
 * the first sale's days vanished from the garage state while its sale row,
 * revenue was still recorded (books said 2× revenue, garage
 * got 1× days). We now extend `packageEndsAt` with an optimistic CAS
 * (`WHERE packageEndsAt = <base we read>`), retrying when another writer
 * moved the base underneath us. The stacking math stays in TS so the Cairo
 * end-of-day rounding in `packageExpiryFrom` is unchanged.
 *
 * Audit F6 (delegate attribution): a client-supplied `delegateId` that is
 * valid-format but non-existent used to be recorded on the sale row + activity
 * log + domain event even though no such delegate exists. We resolve the
 * delegate first; a non-existent id is treated as "no delegate" (null
 * delegateId on the sale row).
 */
const ACTIVATE_CAS_MAX_ATTEMPTS = 4;
const ACTIVATE_CAS_BUSY_ERROR = 'PACKAGE_ACTIVATE_BUSY';

export async function activatePackageDoor(db: D1Db, args: ActivateArgs): Promise<ActivatePackageOutcome> {
  const endpoint = '/api/admin/activate-package';
  const now = Date.now();
  const claimArgs = args.idempotencyKey ? {
    idempotencyKey: args.idempotencyKey,
    endpoint,
    actorUid: args.actorUid,
    requestFingerprint: args.requestFingerprint ?? null
  } : null;
  const claimId = claimArgs ? idempotencyRecordId(claimArgs.idempotencyKey, endpoint, args.actorUid ?? undefined) : null;
  if (claimArgs) {
    const existing = await peekIdempotencyClaim(db, claimArgs, now);
    if (existing?.status === 'duplicate') return existing;
    if (existing?.status === 'reuse-error') return existing;
  }

  const delegate = await resolveDelegate(db, args.delegateId);
  let lastError: string | null = null;
  for (let attempt = 0; attempt < ACTIVATE_CAS_MAX_ATTEMPTS; attempt++) {
    const attemptNow = Date.now();
    const garageRow = await firstRow(
      db,
      'SELECT id, packageEndsAt, isDeleting, referredByGarageId, referredAt, referralRewardDaysGranted, createdByDelegateId, delegateBonusCount FROM garages WHERE id = ?',
      args.garageId
    );
    if (!garageRow) { lastError = 'GARAGE_NOT_FOUND'; break; }
    if (Number(garageRow.isDeleting ?? 0) === 1) { lastError = 'GARAGE_DELETION_IN_PROGRESS'; break; }

    const packages = await listPackagesD1(db);
    const pkg = packages.find((candidate) => candidate.id === args.packageId);
    if (!pkg) { lastError = 'PACKAGE_NOT_FOUND'; break; }

    const observedEndsAt = garageRow.packageEndsAt === null || garageRow.packageEndsAt === undefined
      ? null
      : Number(garageRow.packageEndsAt);
    const baseForStacking = (Number.isFinite(observedEndsAt as number) && (observedEndsAt as number) > attemptNow)
      ? (observedEndsAt as number)
      : attemptNow;
    const newEndsAt = packageExpiryFrom(baseForStacking, pkg.days);
    const daysRemaining = packageDaysRemaining(newEndsAt, attemptNow);
    const delegateId = delegate?.id ?? null;
    const delegateName = delegate?.name ?? '';
    const saleId = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    const resultData: Row = {
      success: true,
      saleId,
      packageEndsAt: newEndsAt,
      daysRemaining,
      packageName: pkg.name,
      priceEgp: pkg.priceEgp
    };
    const resultJson = JSON.stringify(resultData);
    const statements: D1PreparedStatement[] = [];
    if (claimId) {
      const claim = atomicClaimStatement(claimId, endpoint, args.actorUid ?? null, args.requestFingerprint ?? null, resultJson, attemptNow);
      statements.push(db.prepare(claim.sql).bind(...claim.params));
    }

    const casClause = observedEndsAt === null ? 'packageEndsAt IS NULL' : 'packageEndsAt = ?';
    const casParams: unknown[] = [newEndsAt, pkg.id, pkg.name, attemptNow, args.garageId];
    if (observedEndsAt !== null) casParams.push(observedEndsAt);
    const claimGuard = claimId
      ? 'AND EXISTS (SELECT 1 FROM idempotency_records WHERE id = ? AND resultJson = ?)'
      : '';
    if (claimId) casParams.push(claimId, resultJson);
    statements.push(db.prepare(
      `UPDATE garages SET packageEndsAt = ?, packageId = ?, packageName = ?, updatedAt = ? WHERE id = ? AND ${casClause} ${claimGuard}`
    ).bind(...casParams));

    const saleStatementIndex = statements.length;
    statements.push(db.prepare(
      `INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`
    ).bind(saleId, args.garageId, delegateId, pkg.id, pkg.name, pkg.days, pkg.priceEgp, attemptNow));
    const saleGuard = { sql: 'EXISTS (SELECT 1 FROM package_sales WHERE id = ?)', params: [saleId] };
    statements.push(insertActivityLogStmt(db, {
      id: `log_${saleId}`,
      garageId: args.garageId,
      actionType: 'package_sold',
      actorUid: args.actorUid,
      actorRole: args.actorRole ?? 'admin',
      timestamp: attemptNow,
      payload: {
        packageName: pkg.name,
        packageId: pkg.id,
        days: pkg.days,
        amount: pkg.priceEgp,
        packageEndsAt: newEndsAt,
        delegateId,
        delegateName
      }
    }, saleGuard));
    statements.push(...await buildRewardStatements(
      db, { id: String(garageRow.id), ...garageRow }, pkg, attemptNow, saleId, newEndsAt
    ));
    const { statement: eventStatement } = insertDomainEventD1Stmt(db, {
      garageId: args.garageId,
      aggregateType: 'garage',
      aggregateId: args.garageId,
      eventType: 'package_activated',
      actorUid: args.actorUid ?? 'admin',
      actorRole: args.actorRole ?? 'admin',
      idempotencyKey: args.idempotencyKey ?? undefined,
      eventCollectionPath: `garages/${args.garageId}/events`,
      payload: {
        packageId: pkg.id,
        packageName: pkg.name,
        days: pkg.days,
        priceEgp: pkg.priceEgp,
        packageEndsAt: newEndsAt,
        delegateId
      }
    }, saleGuard);
    statements.push(eventStatement);
    if (claimId) {
      statements.push(db.prepare(
        'DELETE FROM idempotency_records WHERE id = ? AND resultJson = ? AND NOT EXISTS (SELECT 1 FROM package_sales WHERE id = ?)'
      ).bind(claimId, resultJson, saleId));
    }

    let results;
    try {
      results = await db.batch(statements);
    } catch (error) {
      if (claimArgs) {
        const existing = await peekIdempotencyClaim(db, claimArgs, attemptNow);
        if (existing?.status === 'duplicate') return existing;
        if (existing?.status === 'reuse-error') return existing;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes('UNIQUE constraint failed: package_sales.id')) {
        lastError = ACTIVATE_CAS_BUSY_ERROR;
        continue;
      }
      throw error;
    }
    if (Number(results[saleStatementIndex]?.meta.changes ?? 0) > 0) return { status: 'ok', resultData };
    if (claimArgs) {
      const existing = await peekIdempotencyClaim(db, claimArgs, attemptNow);
      if (existing?.status === 'duplicate') return existing;
      if (existing?.status === 'reuse-error') return existing;
    }
    lastError = ACTIVATE_CAS_BUSY_ERROR;
  }

  if (lastError === ACTIVATE_CAS_BUSY_ERROR) return { status: 'not-found', error: 'PACKAGE_ACTIVATE_BUSY' };
  return { status: 'not-found', error: (lastError ?? 'PACKAGE_NOT_FOUND') as string };
}
