/**
 * Current delegate package-request store. The delegate comes from the
 * authenticated session and the garage must be created by that delegate.
 * Approval activates the package through packageActivation; the fixed
 * delegate bonus is calculated separately by rewardWrites.ts.
 */
import { firstRow, type D1Db, type Row } from '../repos/rows';
import { activatePackageDoor, delegateNameOf, listPackagesD1, type ActivatePackageOutcome } from './packageActivation';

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
