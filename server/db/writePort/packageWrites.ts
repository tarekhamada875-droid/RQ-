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
import { firstRow, type D1Db, type Row } from '../repos/rows';
import { claimIdempotencyRecord, deleteStaleIdempotencyClaim, saveIdempotencyResult } from '../repos/idempotency';
import { insertActivityLog } from '../repos/activityLogs';
import { insertDomainEventD1 } from '../repos/events';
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
async function grantReferralRewards(
  db: D1Db,
  garage: {
    id: string;
    referredByGarageId?: unknown;
    referredAt?: unknown;
    referralRewardDaysGranted?: unknown;
    createdByDelegateId?: unknown;
    delegateBonusCount?: unknown;
  },
  attemptNow: number
): Promise<void> {
  const referredAt = Number(garage.referredAt ?? 0);
  const referrerGarageId = typeof garage.referredByGarageId === 'string' && garage.referredByGarageId ? garage.referredByGarageId : null;
  if (referrerGarageId && referredAt > 0) {
    const sumRow = await firstRow(
      db, 'SELECT COALESCE(SUM(days), 0) AS total FROM package_sales WHERE garageId = ? AND createdAt >= ?',
      garage.id, referredAt
    );
    const purchasedDays = Number(sumRow?.total ?? 0);
    const eligible = Math.floor(purchasedDays / REFERRAL_REWARD_DAYS_PER);
    const due = eligible - Number(garage.referralRewardDaysGranted ?? 0);
    if (due > 0) {
      const referrer = await firstRow(db, 'SELECT id, packageEndsAt FROM garages WHERE id = ?', referrerGarageId);
      if (referrer) {
        const referrerEndsAt = Number(referrer.packageEndsAt ?? 0);
        const baseForStacking = referrerEndsAt > attemptNow ? referrerEndsAt : attemptNow;
        await db.prepare('UPDATE garages SET packageEndsAt = ?, updatedAt = ? WHERE id = ?')
          .bind(packageExpiryFrom(baseForStacking, due), attemptNow, referrerGarageId).run();
        await insertActivityLog(db, {
          id: `log_reward_${garage.id}_${attemptNow}_ref`,
          garageId: garage.id,
          actionType: 'referral_reward_granted',
          actorUid: 'server',
          actorRole: 'admin',
          timestamp: attemptNow,
          payload: { referrerGarageId, days: due, purchasedDays }
        });
        await db.prepare('UPDATE garages SET referralRewardDaysGranted = ? WHERE id = ?')
          .bind(eligible, garage.id).run();
      }
    }
  }

  const createdByDelegateId = typeof garage.createdByDelegateId === 'string' && garage.createdByDelegateId ? garage.createdByDelegateId : null;
  if (createdByDelegateId) {
    const sumRow = await firstRow(
      db, 'SELECT COALESCE(SUM(priceEgp), 0) AS total FROM package_sales WHERE garageId = ?',
      garage.id
    );
    const spentEgp = Number(sumRow?.total ?? 0);
    const dueCount = Math.floor(spentEgp / DELEGATE_BONUS_STEP_EGP);
    const bonusDue = dueCount - Number(garage.delegateBonusCount ?? 0);
    if (bonusDue > 0) {
      const amount = bonusDue * DELEGATE_BONUS_EGP;
      // Audit F8's COALESCE guard stays: insertDelegate may leave the pot NULL.
      const payout = await db.prepare(
        'UPDATE delegates SET totalRechargedAmount = COALESCE(totalRechargedAmount, 0) + ?, updatedAt = ? WHERE id = ?'
      ).bind(amount, attemptNow, createdByDelegateId).run();
      if ((payout.meta.changes ?? 0) > 0) {
        await insertActivityLog(db, {
          id: `log_reward_${garage.id}_${attemptNow}_bon`,
          garageId: garage.id,
          actionType: 'delegate_bonus_granted',
          actorUid: 'server',
          actorRole: 'admin',
          timestamp: attemptNow,
          payload: { delegateId: createdByDelegateId, amount, spentEgp }
        });
        await db.prepare('UPDATE garages SET delegateBonusCount = ? WHERE id = ?')
          .bind(dueCount, garage.id).run();
      }
    }
  }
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
  const now = Date.now();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/admin/activate-package',
      actorUid: args.actorUid,
      requestFingerprint: args.requestFingerprint ?? null
    }, now);
    if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  // F6: resolve the delegate ONCE, before any write. A non-existent
  // delegate id collapses to null — the sale is recorded unattributed.
  const delegate = await resolveDelegate(db, args.delegateId);

  // F4: optimistic CAS retry loop. We re-read packageEndsAt each attempt;
  // the UPDATE only lands if the base hasn't moved. On 0 changes we loop.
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

    // CAS: only update if packageEndsAt is still what we read (or still
    // null/missing). A concurrent activation that already wrote a new
    // expiry yields 0 changes → we loop, re-read the moved base, recompute.
    // Param order matches the SQL: SET(4) then WHERE id(1) then CAS(0 or 1).
    const casClause = observedEndsAt === null
      ? 'packageEndsAt IS NULL'
      : 'packageEndsAt = ?';
    const casParams: (number | string)[] = [newEndsAt, pkg.id, pkg.name, attemptNow, args.garageId];
    if (observedEndsAt !== null) casParams.push(observedEndsAt);
    const updateResult = await db.prepare(
      `UPDATE garages SET packageEndsAt = ?, packageId = ?, packageName = ?, updatedAt = ? WHERE id = ? AND ${casClause}`
    ).bind(...casParams).run();
    const changes = updateResult.meta.changes ?? 0;
    if (changes === 0) {
      // Lost the race — another writer moved packageEndsAt. Retry.
      lastError = ACTIVATE_CAS_BUSY_ERROR;
      continue;
    }

    const saleId = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    await db.prepare(
      `INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(saleId, args.garageId, delegateId, pkg.id, pkg.name, pkg.days, pkg.priceEgp, attemptNow).run();

    await insertActivityLog(db, {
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
    });

    await grantReferralRewards(db, { id: String(garageRow.id), ...garageRow }, attemptNow);

    await insertDomainEventD1(db, {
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
    });

    const resultData: Row = {
      success: true,
      saleId,
      packageEndsAt: newEndsAt,
      daysRemaining,
      packageName: pkg.name,
      priceEgp: pkg.priceEgp
    };
    if (claimId) await saveIdempotencyResult(db, claimId, resultData);
    return { status: 'ok', resultData };
  }

  // Exhausted retries or hit a hard not-found. If we claimed an idempotency
  // record but produced no result, drop the stale claim so a retry with the
  // same key doesn't see a "duplicate" with no cached result.
  if (claimId) await deleteStaleIdempotencyClaim(db, claimId);
  if (lastError === ACTIVATE_CAS_BUSY_ERROR) {
    // Extremely unlikely (4 retries on a sub-second window), but surface it
    // so the client can retry with a fresh idempotency key rather than
    // silently losing the sale.
    return { status: 'not-found', error: 'PACKAGE_ACTIVATE_BUSY' };
  }
  return { status: 'not-found', error: (lastError ?? 'PACKAGE_NOT_FOUND') as string };
}

export async function createPackageRequestDoor(
  db: D1Db,
  args: { delegateId: string; garageId: string; packageId: string }
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const now = Date.now();
  const garageRow = await firstRow(db, 'SELECT id, name, status FROM garages WHERE id = ?', args.garageId);
  if (!garageRow) return { ok: false, error: 'GARAGE_NOT_FOUND' };
  if (String(garageRow.status ?? '') !== 'approved') return { ok: false, error: 'GARAGE_NOT_APPROVED' };

  const packages = await listPackagesD1(db);
  const pkg = packages.find((candidate) => candidate.id === args.packageId);
  if (!pkg) return { ok: false, error: 'PACKAGE_NOT_FOUND' };
  if (!pkg.availableToDelegates) return { ok: false, error: 'PACKAGE_NOT_AVAILABLE_TO_DELEGATES' };

  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const delegateName = await delegateNameOf(db, args.delegateId);
  const garageName = typeof garageRow.name === 'string' ? garageRow.name : '';

  // Audit F5: the original SELECT-then-INSERT duplicate check was a TOCTOU
  // race — two concurrent requests from the same delegate for the same
  // garage+package both saw no pending row, both inserted, and the admin
  // could then approve both → double sale. We collapse the check + insert
  // into a single atomic `INSERT ... SELECT ... WHERE NOT EXISTS (...)`
  // statement: exactly one of the racing requests wins (1 row inserted),
  // the other gets 0 changes → REQUEST_ALREADY_PENDING. SQLite/D1 evaluate
  // the NOT EXISTS at statement-commit time, so the guard is race-proof.
  const insertResult = await db.prepare(
    `INSERT INTO package_requests (id, delegateId, delegateName, garageId, garageName, packageId, packageName, days, priceEgp, status, createdAt)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?
     WHERE NOT EXISTS (
       SELECT 1 FROM package_requests
       WHERE delegateId = ? AND garageId = ? AND packageId = ? AND status = 'pending'
     )`
  ).bind(
    id, args.delegateId, delegateName, args.garageId, garageName,
    pkg.id, pkg.name, pkg.days, pkg.priceEgp, now,
    args.delegateId, args.garageId, args.packageId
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
  // itself (deleteStaleIdempotencyClaim on non-ok), so a retry with the same
  // key will re-claim cleanly.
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
 * dropped from the history forever. The sibling `listActivityLogsInRange`
 * repo already used the correct composite pattern; the package_sales repos
 * didn't and are now aligned with it.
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
  // compositeCursorClause returns " WHERE (...)" — swap the leading WHERE for
  // AND so the parenthesized composite guard stays scoped to this garage.
  const wherePrefix = cc.where ? cc.where.replace('WHERE', 'AND') : '';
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
  // See listGaragePackageSalesD1: keep the composite guard scoped to this
  // delegate by swapping the leading WHERE for AND (parens preserved).
  const wherePrefix = cc.where ? cc.where.replace('WHERE', 'AND') : '';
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
