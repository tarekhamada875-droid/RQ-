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
import { packageExpiryFrom, packageDaysRemaining, parsePackageCatalogJson, REFERRAL_REWARD_DAYS_PER, DELEGATE_BONUS_STEP_EGP, DELEGATE_BONUS_EGP, type PackageDef } from '../../domain/packages';

export type PackageSaleEntry = {
  id: string;
  garageId: string;
  garageName: string;
  delegateId: string | null;
  packageName: string;
  days: number;
  priceEgp: number;
  createdAt: number;
};

export type PackageRequestListEntry = {
  id: string;
  garageId: string;
  garageName: string;
  delegateId: string;
  delegateName: string;
  packageId: string;
  packageName: string;
  days: number;
  priceEgp: number;
  status: string;
  createdAt: number;
  reviewedAt: number | null;
  rejectionReason: string | null;
};

function listEntryFromRequestRow(row: Row): PackageRequestListEntry {
  return {
    id: String(row.id),
    garageId: String(row.garageId ?? ''),
    garageName: typeof row.garageName === 'string' ? row.garageName : '',
    delegateId: String(row.delegateId ?? ''),
    delegateName: typeof row.delegateName === 'string' ? row.delegateName : '',
    packageId: String(row.packageId ?? ''),
    packageName: typeof row.packageName === 'string' ? row.packageName : '',
    days: Number(row.days ?? 0),
    priceEgp: Number(row.priceEgp ?? 0),
    status: String(row.status ?? 'pending'),
    createdAt: Number(row.createdAt ?? 0),
    reviewedAt: row.reviewedAt === null || row.reviewedAt === undefined ? null : Number(row.reviewedAt),
    rejectionReason: typeof row.rejectionReason === 'string' && row.rejectionReason ? row.rejectionReason : null
  };
}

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

async function delegateNameOf(db: D1Db, delegateId: string): Promise<string> {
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
 * Referral rewards, granted by the server right after a paid sale lands
 * (owner decision 2026-12-17). Counters live on the buying garage:
 *   * `referralRewardDaysGranted` — reward days its referrer already earned
 *     from this garage's purchases (only sales after `referredAt` count).
 *   * `delegateBonusCount` — 50-EGP bonuses already paid for this garage's
 *     lifetime spend (only garages with `createdByDelegateId` pay).
 * Eligible = floor(progress / step); the delta over the counter is granted
 * now, so a failed grant is simply retried on the next sale.
 */
async function buildReferralRewardStatements(
  db: D1Db,
  garage: Row,
  pkg: PackageDef,
  attemptNow: number,
  saleId: string,
  newEndsAt: number
): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  const garageId = String(garage.id);
  const referredAt = Number(garage.referredAt ?? 0);
  const referrerGarageId = typeof garage.referredByGarageId === 'string' && garage.referredByGarageId ? garage.referredByGarageId : null;
  if (referrerGarageId && referredAt > 0) {
    const sumRow = await firstRow(
      db, 'SELECT COALESCE(SUM(days), 0) AS total FROM package_sales WHERE garageId = ? AND createdAt >= ? AND priceEgp > 0',
      garageId, referredAt
    );
    const purchasedDays = Number(sumRow?.total ?? 0) + (attemptNow >= referredAt && pkg.priceEgp > 0 ? pkg.days : 0);
    const eligible = Math.floor(purchasedDays / REFERRAL_REWARD_DAYS_PER);
    const due = eligible - Number(garage.referralRewardDaysGranted ?? 0);
    if (due > 0) {
      const referrer = referrerGarageId === garageId
        ? { id: garageId, packageEndsAt: newEndsAt }
        : await firstRow(db, 'SELECT id, packageEndsAt FROM garages WHERE id = ?', referrerGarageId);
      if (referrer) {
        const referrerEndsAt = Number(referrer.packageEndsAt ?? 0);
        const baseForStacking = referrerEndsAt > attemptNow ? referrerEndsAt : attemptNow;
        const rewardEndsAt = packageExpiryFrom(baseForStacking, due);
        const rewardGuard = {
          sql: 'EXISTS (SELECT 1 FROM package_sales WHERE id = ?) AND EXISTS (SELECT 1 FROM garages WHERE id = ?)',
          params: [saleId, referrerGarageId]
        };
        const observedReferrerEndsAt = referrerGarageId === garageId
          ? newEndsAt
          : (referrer.packageEndsAt === null || referrer.packageEndsAt === undefined ? null : Number(referrer.packageEndsAt));
        const referrerCasClause = observedReferrerEndsAt === null ? 'packageEndsAt IS NULL' : 'packageEndsAt = ?';
        const referrerCasParams: unknown[] = [rewardEndsAt, attemptNow, referrerGarageId];
        if (observedReferrerEndsAt !== null) referrerCasParams.push(observedReferrerEndsAt);
        referrerCasParams.push(saleId);
        statements.push(db.prepare(
          `UPDATE garages SET packageEndsAt = ?, updatedAt = ?
           WHERE id = ? AND ${referrerCasClause} AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?)`
        ).bind(...referrerCasParams));
        // Tripwire: if the referrer CAS updated 0 rows, re-inserting the claimed
        // sale id forces a UNIQUE-error rollback so activation retries instead.
        statements.push(db.prepare(
          `INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt)
           SELECT ?, ?, NULL, ?, ?, ?, ?, ?
           WHERE changes() = 0 AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?)`
        ).bind(saleId, garageId, pkg.id, pkg.name, pkg.days, pkg.priceEgp, attemptNow, saleId));
        statements.push(insertActivityLogStmt(db, {
          id: `log_reward_${garageId}_${attemptNow}_ref`,
          garageId,
          actionType: 'referral_reward_granted',
          actorUid: 'server',
          actorRole: 'admin',
          timestamp: attemptNow,
          payload: { referrerGarageId, days: due, purchasedDays }
        }, rewardGuard));
        statements.push(db.prepare(
          'UPDATE garages SET referralRewardDaysGranted = ? WHERE id = ? AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?) AND EXISTS (SELECT 1 FROM garages WHERE id = ?)'
        ).bind(eligible, garageId, saleId, referrerGarageId));
      }
    }
  }

  const createdByDelegateId = typeof garage.createdByDelegateId === 'string' && garage.createdByDelegateId ? garage.createdByDelegateId : null;
  if (createdByDelegateId) {
    const sumRow = await firstRow(
      db, 'SELECT COALESCE(SUM(priceEgp), 0) AS total FROM package_sales WHERE garageId = ?',
      garageId
    );
    const spentEgp = Number(sumRow?.total ?? 0) + pkg.priceEgp;
    const dueCount = Math.floor(spentEgp / DELEGATE_BONUS_STEP_EGP);
    const bonusDue = dueCount - Number(garage.delegateBonusCount ?? 0);
    if (bonusDue > 0) {
      const amount = bonusDue * DELEGATE_BONUS_EGP;
      const logId = `log_reward_${garageId}_${attemptNow}_bon`;
      statements.push(db.prepare(
        'UPDATE delegates SET totalCommissionEarned = MAX(COALESCE(totalCommissionEarned, 0), COALESCE(totalRechargedAmount, 0)) + ?, totalRechargedAmount = COALESCE(totalRechargedAmount, 0) + ?, updatedAt = ? WHERE id = ? AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?)'
      ).bind(amount, amount, attemptNow, createdByDelegateId, saleId));
      statements.push(insertActivityLogStmt(db, {
        id: logId,
        garageId,
        actionType: 'delegate_bonus_granted',
        actorUid: 'server',
        actorRole: 'admin',
        timestamp: attemptNow,
        payload: { delegateId: createdByDelegateId, amount, spentEgp }
      }, { sql: 'changes() = 1', params: [] }));
      statements.push(db.prepare(
        'UPDATE garages SET delegateBonusCount = ? WHERE id = ? AND EXISTS (SELECT 1 FROM package_sales WHERE id = ?) AND EXISTS (SELECT 1 FROM activity_logs WHERE id = ?)'
      ).bind(dueCount, garageId, saleId, logId));
    }
  }
  return statements;
}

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
    statements.push(...await buildReferralRewardStatements(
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

export async function createPackageRequestDoor(
  db: D1Db,
  args: { delegateId: string; garageId: string; packageId: string }
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const now = Date.now();
  const garageRow = await firstRow(db, 'SELECT id, name, status, createdByDelegateId FROM garages WHERE id = ?', args.garageId);
  if (!garageRow || String(garageRow.createdByDelegateId ?? '') !== args.delegateId) return { ok: false, error: 'GARAGE_NOT_FOUND' };
  if (String(garageRow.status ?? '') !== 'approved') return { ok: false, error: 'GARAGE_NOT_APPROVED' };

  const packages = await listPackagesD1(db);
  const pkg = packages.find((candidate) => candidate.id === args.packageId);
  if (!pkg) return { ok: false, error: 'PACKAGE_NOT_FOUND' };
  if (!pkg.availableToDelegates) return { ok: false, error: 'PACKAGE_NOT_AVAILABLE_TO_DELEGATES' };

  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const delegateName = await delegateNameOf(db, args.delegateId);
  const garageName = typeof garageRow.name === 'string' ? garageRow.name : '';

  const insertResult = await db.prepare(
    `INSERT INTO package_requests (id, delegateId, delegateName, garageId, garageName, packageId, packageName, days, priceEgp, status, createdAt)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?
     WHERE NOT EXISTS (
       SELECT 1 FROM package_requests
       WHERE garageId = ? AND status = 'pending'
     )`
  ).bind(
    id, args.delegateId, delegateName, args.garageId, garageName,
    pkg.id, pkg.name, pkg.days, pkg.priceEgp, now,
    args.garageId
  ).run();
  if ((insertResult.meta.changes ?? 0) === 0) {
    return { ok: false, error: 'REQUEST_ALREADY_PENDING' };
  }
  return { ok: true, id };
}

export async function listDelegatePackageRequestsD1(db: D1Db, delegateId: string, limit = 50): Promise<PackageRequestListEntry[]> {
  const result = await db.prepare(
    'SELECT * FROM package_requests WHERE delegateId = ? ORDER BY createdAt DESC LIMIT ?'
  ).bind(delegateId, limit).all();
  return ((result.results || []) as Row[]).map(listEntryFromRequestRow);
}

export async function queryAdminPackageRequestsD1(db: D1Db, status: string, limit = 50): Promise<{ requests: PackageRequestListEntry[]; hasMore: boolean }> {
  const result = await db.prepare(
    'SELECT * FROM package_requests WHERE status = ? ORDER BY createdAt DESC LIMIT ?'
  ).bind(status, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  return { requests: rows.slice(0, limit).map(listEntryFromRequestRow), hasMore };
}

/**
 * Audit F2 + F7: the original approve door read `status === 'pending'` and
 * later did a plain `UPDATE ... SET status = 'approved'` with no CAS guard.
 * Two concurrent approves (different admins / different idempotency keys)
 * both passed the check, both called `activatePackageDoor`, and both
 * inserted a sale + stacked days + paid commission — only one
 * `status='approved'` row survived, but the money was moved twice.
 *
 * Fix: claim the request with an atomic conditional UPDATE
 * (`pending → approved` only `WHERE status = 'pending'`) BEFORE activating.
 * Exactly one approver wins (1 change); the loser gets `request-not-pending`
 * before any sale/commission write happens. If activation then fails (e.g.
 * garage was deleted or package retired between request creation and
 * approval — F7), we revert the request back to `pending` with another CAS
 * (`approved → pending`) so an admin can retry / investigate instead of
 * being left with an "approved" request that has no sale. The revert is
 * safe because no other approver could have won the original claim.
 */
export async function approvePackageRequestDoor(
  db: D1Db,
  args: { requestId: string; actorUid: string | null; idempotencyKey?: string | null }
): Promise<ActivatePackageOutcome | { status: 'request-not-found' } | { status: 'request-not-pending' }> {
  const now = Date.now();
  const requestRow = await firstRow(db, 'SELECT * FROM package_requests WHERE id = ?', args.requestId);
  if (!requestRow) return { status: 'request-not-found' };

  // Atomic claim: pending → approved. 0 changes means another reviewer
  // (approve OR reject) already finalized this request.
  const claim = await db.prepare(
    "UPDATE package_requests SET status = 'approved', reviewedAt = ?, reviewedBy = ? WHERE id = ? AND status = 'pending'"
  ).bind(now, args.actorUid ?? 'admin', args.requestId).run();
  if ((claim.meta.changes ?? 0) === 0) {
    // The row may have been deleted between the SELECT and the UPDATE.
    const stillThere = await firstRow(db, 'SELECT status FROM package_requests WHERE id = ?', args.requestId);
    if (!stillThere) return { status: 'request-not-found' };
    return { status: 'request-not-pending' };
  }

  const outcome = await activatePackageDoor(db, {
    garageId: String(requestRow.garageId),
    packageId: String(requestRow.packageId),
    delegateId: String(requestRow.delegateId ?? '') || null,
    actorUid: args.actorUid,
    actorRole: 'admin',
    idempotencyKey: args.idempotencyKey,
    requestFingerprint: args.requestId
  });

  // F7: activation failed after we claimed the request. Revert to pending so
  // the request isn't stranded as "approved with no sale". The idempotency
  // claim inside activatePackageDoor is already cleaned up by the door
  // itself on non-ok outcomes, so a retry with the same key will re-claim cleanly.
  if (outcome.status !== 'ok') {
    await db.prepare(
      "UPDATE package_requests SET status = 'pending', reviewedAt = NULL, reviewedBy = NULL WHERE id = ? AND status = 'approved'"
    ).bind(args.requestId).run();
    return outcome;
  }
  return outcome;
}

/**
 * Audit F3: the original reject door read `status === 'pending'` then did a
 * plain `UPDATE ... SET status = 'rejected'`. A concurrent approve could
 * run between the read and the write — the approve's side-effects (sale +
 * days + commission) would land, and then reject would overwrite the status
 * to 'rejected', hiding the fact that money was moved. The CAS
 * `WHERE status = 'pending'` makes reject atomic with approve: exactly one
 * wins, the other sees `request-not-pending`.
 */
export async function rejectPackageRequestDoor(
  db: D1Db,
  args: { requestId: string; reason: string | null; actorUid: string | null }
): Promise<{ status: 'request-not-found' } | { status: 'request-not-pending' } | { status: 'ok' }> {
  const now = Date.now();
  const result = await db.prepare(
    "UPDATE package_requests SET status = 'rejected', rejectionReason = ?, reviewedAt = ?, reviewedBy = ? WHERE id = ? AND status = 'pending'"
  ).bind(args.reason, now, args.actorUid ?? 'admin', args.requestId).run();
  if ((result.meta.changes ?? 0) === 0) {
    const stillThere = await firstRow(db, 'SELECT status FROM package_requests WHERE id = ?', args.requestId);
    if (!stillThere) return { status: 'request-not-found' };
    return { status: 'request-not-pending' };
  }
  return { status: 'ok' };
}

/**
 * Composite pagination cursor for package_sales lists. Encodes both the
 * timestamp and the row id so the page boundary uses a strict
 * (createdAt DESC, id DESC) ordering and never skips same-millisecond rows.
 *
 * Audit F9: the original cursor was a bare `createdAt` epoch-ms number and
 * the WHERE was `createdAt < ?`. Two sales sharing the same millisecond
 * (rare but possible — `Date.now()` has ms resolution and the admin can
 * fire two activations in the same ms) would be split across a page
 * boundary: the page returned the first one as its last row, emitted
 * `nextCursor = createdAt`, and the next page's `WHERE createdAt < cursor`
 * excluded ALL remaining rows at that same millisecond — they were silently
 * dropped from the history forever.
 *
 * The cursor is opaque to the client (it round-trips `nextCursor`
 * unchanged). Format: `${createdAt}.${id}`.
 */
export function encodePackageSalesCursor(createdAt: number, id: string): string {
  return `${createdAt}.${id}`;
}

export function decodePackageSalesCursor(raw: unknown): { createdAt: number; id: string } | null {
  if (typeof raw !== 'string' || !raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot >= raw.length - 1) return null;
  const createdAt = Number(raw.slice(0, dot));
  const id = raw.slice(dot + 1);
  if (!Number.isFinite(createdAt) || !id || id.length > 128) return null;
  return { createdAt, id };
}

/** Common row→sale mapper for the admin (joined) sales list. */
function saleRowMapper(garageIdFallback: string | null) {
  return (row: Row) => ({
    id: String(row.id),
    garageId: String(row.garageId ?? (garageIdFallback ?? '')),
    garageName: typeof row.garageName === 'string' && row.garageName ? row.garageName : String(row.garageId ?? (garageIdFallback ?? '')),
    delegateId: row.delegateId === null || row.delegateId === undefined ? null : String(row.delegateId),
    packageName: typeof row.packageName === 'string' ? row.packageName : '',
    days: Number(row.days ?? 0),
    priceEgp: Number(row.priceEgp ?? 0),
    createdAt: Number(row.createdAt ?? 0)
  });
}

/**
 * Builds the composite-cursor WHERE clause fragment and bind params. Returns
 * `{ where, params }` where `where` is empty (first page, no cursor) or the
 * strict `(createdAt < ?) OR (createdAt = ? AND id < ?)` guard.
 */
function compositeCursorClause(alias: string | null, cursor: { createdAt: number; id: string } | null): { where: string; params: (number | string)[] } {
  if (!cursor) return { where: '', params: [] };
  const col = alias ? `${alias}.createdAt` : 'createdAt';
  const idCol = alias ? `${alias}.id` : 'id';
  return {
    where: ` WHERE (${col} < ?) OR (${col} = ? AND ${idCol} < ?)`,
    params: [cursor.createdAt, cursor.createdAt, cursor.id]
  };
}

export async function listPackageSalesD1(
  db: D1Db,
  limit = 50,
  cursor: { createdAt: number; id: string } | null = null
): Promise<{ sales: PackageSaleEntry[]; hasMore: boolean; nextCursor: string | null }> {
  const { where, params } = compositeCursorClause('s', cursor);
  const result = await db.prepare(
    `SELECT s.*, g.name AS garageName FROM package_sales s
     LEFT JOIN garages g ON g.id = s.garageId${where}
     ORDER BY s.createdAt DESC, s.id DESC LIMIT ?`
  ).bind(...params, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    sales: page.map(saleRowMapper(null)),
    hasMore,
    nextCursor: hasMore && last ? encodePackageSalesCursor(Number(last.createdAt), String(last.id)) : null
  };
}

export async function totalPackageRevenueD1(db: D1Db): Promise<number> {
  const row = await firstRow(db, 'SELECT COALESCE(SUM(priceEgp), 0) AS total FROM package_sales');
  return Number(row?.total ?? 0);
}

/** One garage's own purchase history (the garage-side charge-history page). */
export async function listGaragePackageSalesD1(
  db: D1Db,
  garageId: string,
  limit = 50,
  cursor: { createdAt: number; id: string } | null = null
): Promise<{ sales: PackageSaleEntry[]; hasMore: boolean; nextCursor: string | null }> {
  const cc = compositeCursorClause(null, cursor);
  // The composite guard is an OR-group; it must stay wrapped in parentheses
  // after AND so it cannot escape the garage scope (AND binds tighter than
  // OR — an unwrapped OR would leak other garages' sales into page 2+).
  const wherePrefix = cc.where ? ` AND (${cc.where.replace(/^\s*WHERE\s*/, '')})` : '';
  const result = await db.prepare(
    `SELECT id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt
     FROM package_sales WHERE garageId = ?${wherePrefix}
     ORDER BY createdAt DESC, id DESC LIMIT ?`
  ).bind(garageId, ...cc.params, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const mapper = saleRowMapper(garageId);
  // The garage-side list historically returns the garageId as garageName
  // (the garage already knows its own name); preserve that contract.
  return {
    sales: page.map((row) => ({ ...mapper(row), garageName: garageId })),
    hasMore,
    nextCursor: hasMore && last ? encodePackageSalesCursor(Number(last.createdAt), String(last.id)) : null
  };
}


/** One delegate's own sales history (the delegate-side sales record). */
export async function listDelegatePackageSalesD1(
  db: D1Db,
  delegateId: string,
  limit = 20,
  cursor: { createdAt: number; id: string } | null = null
): Promise<{ sales: Array<PackageSaleEntry & { garageName: string }>; hasMore: boolean; nextCursor: string | null }> {
  const cc = compositeCursorClause('s', cursor);
  // See listGaragePackageSalesD1: the OR-group stays parenthesized so it
  // cannot escape the delegate scope on later pages.
  const wherePrefix = cc.where ? ` AND (${cc.where.replace(/^\s*WHERE\s*/, '')})` : '';
  const result = await db.prepare(
    `SELECT s.*, g.name AS garageName FROM package_sales s
     LEFT JOIN garages g ON g.id = s.garageId
     WHERE s.delegateId = ?${wherePrefix}
     ORDER BY s.createdAt DESC, s.id DESC LIMIT ?`
  ).bind(delegateId, ...cc.params, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    sales: page.map((row) => {
      const m = saleRowMapper(null)(row);
      return { ...m, delegateId };
    }),
    hasMore,
    nextCursor: hasMore && last ? encodePackageSalesCursor(Number(last.createdAt), String(last.id)) : null
  };
}
