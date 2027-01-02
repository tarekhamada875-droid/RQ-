/**
 * Garage payment-request store (owner decision 2027-01): the garage owner
 * submits a renewal request STRAIGHT to the admin — no delegate middleman.
 * The request alone never proves payment; the admin verifies the actual
 * transfer and approves or rejects. Approval activates the package through
 * packageActivation; the delegate spending bonus is calculated separately by
 * rewardWrites.ts from garages.createdByDelegateId — never from the request.
 */
import { firstRow, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import { atomicClaimStatement, idempotencyRecordId, peekIdempotencyClaim } from '../repos/idempotency';
import { activatePackageDoor, listPackagesD1, type ActivatePackageOutcome } from './packageActivation';

export type GaragePaymentRequest = {
  id: string;
  garageId: string;
  garageName: string;
  packageId: string;
  packageName: string;
  days: number;
  priceEgp: number;
  senderPhone: string;
  status: string;
  createdAt: number;
  reviewedAt: number | null;
  rejectionReason: string | null;
};

function requestFromRow(row: Row): GaragePaymentRequest {
  return {
    id: String(row.id),
    garageId: String(row.garageId ?? ''),
    garageName: typeof row.garageName === 'string' ? row.garageName : '',
    packageId: String(row.packageId ?? ''),
    packageName: typeof row.packageName === 'string' ? row.packageName : '',
    days: Number(row.days ?? 0),
    priceEgp: Number(row.priceEgp ?? 0),
    senderPhone: typeof row.senderPhone === 'string' ? row.senderPhone : '',
    status: String(row.status ?? 'pending'),
    createdAt: Number(row.createdAt ?? 0),
    reviewedAt: row.reviewedAt === null || row.reviewedAt === undefined ? null : Number(row.reviewedAt),
    rejectionReason: typeof row.rejectionReason === 'string' && row.rejectionReason ? row.rejectionReason : null
  };
}

const CREATE_REQUEST_ENDPOINT = '/api/garages/package-requests';

/**
 * Creates a garage payment request. The garage comes from the authenticated
 * session (never the body), must be approved, and the package must exist in
 * the current catalog. One pending request per garage at a time — the guard
 * is an atomic `INSERT ... WHERE NOT EXISTS (pending for this garage)`, so
 * two concurrent submissions cannot both win.
 *
 * `idempotencyKey` is optional: when present, the claim + request insert
 * commit in one atomic batch (INSERT-ON-CONFLICT idempotency — the
 * concurrency guard for retried user intents), and a retry with the same key
 * returns the cached `{ success, id }` instead of creating a second request.
 * The claim is cleaned up when the insert loses to an existing pending
 * request, so a later retry surfaces the same business error again.
 */
export async function createGaragePaymentRequestDoor(
  db: D1Db,
  args: {
    garageId: string;
    packageId: string;
    senderPhone: string;
    idempotencyKey?: string | null;
    actorUid: string | null;
    requestFingerprint?: string | null;
  }
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const now = Date.now();
  const garageRow = await firstRow(db, 'SELECT id, name, status FROM garages WHERE id = ?', args.garageId);
  if (!garageRow) return { ok: false, error: 'GARAGE_NOT_FOUND' };
  if (String(garageRow.status ?? '') !== 'approved') return { ok: false, error: 'GARAGE_NOT_APPROVED' };

  const packages = await listPackagesD1(db);
  const pkg = packages.find((candidate) => candidate.id === args.packageId);
  if (!pkg) return { ok: false, error: 'PACKAGE_NOT_FOUND' };

  const claimArgs = args.idempotencyKey ? {
    idempotencyKey: args.idempotencyKey,
    endpoint: CREATE_REQUEST_ENDPOINT,
    actorUid: args.actorUid,
    requestFingerprint: args.requestFingerprint ?? null
  } : null;
  if (claimArgs) {
    const existing = await peekIdempotencyClaim(db, claimArgs, now);
    if (existing?.status === 'duplicate') {
      const cached = (existing.cachedResult ?? {}) as { id?: unknown };
      const id = typeof cached.id === 'string' && cached.id ? cached.id : null;
      return id ? { ok: true, id } : { ok: false, error: 'IDEMPOTENCY_KEY_REUSE' };
    }
    if (existing?.status === 'reuse-error') return { ok: false, error: 'IDEMPOTENCY_KEY_REUSE' };
  }

  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const garageName = typeof garageRow.name === 'string' ? garageRow.name : '';
  const resultJson = JSON.stringify({ success: true, id });
  const claimId = claimArgs ? idempotencyRecordId(claimArgs.idempotencyKey, claimArgs.endpoint, args.actorUid ?? undefined) : null;

  const statements: D1PreparedStatement[] = [];
  if (claimArgs && claimId) {
    const claim = atomicClaimStatement(claimId, claimArgs.endpoint, args.actorUid ?? null, claimArgs.requestFingerprint ?? null, resultJson, now);
    statements.push(db.prepare(claim.sql).bind(...claim.params));
  }
  const insertIndex = statements.length;
  statements.push(db.prepare(
    `INSERT INTO garage_package_requests (id, garageId, garageName, packageId, packageName, days, priceEgp, senderPhone, status, createdAt)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?
     WHERE NOT EXISTS (
       SELECT 1 FROM garage_package_requests
       WHERE garageId = ? AND status = 'pending'
     )`
  ).bind(id, args.garageId, garageName, pkg.id, pkg.name, pkg.days, pkg.priceEgp, args.senderPhone, now, args.garageId));
  if (claimArgs && claimId) {
    // The insert lost to an existing pending request — drop the claim so a
    // later retry with the same key re-runs and surfaces the same error.
    statements.push(db.prepare(
      'DELETE FROM idempotency_records WHERE id = ? AND resultJson = ? AND NOT EXISTS (SELECT 1 FROM garage_package_requests WHERE id = ?)'
    ).bind(claimId, resultJson, id));
  }

  let results;
  try {
    results = await db.batch(statements);
  } catch (error) {
    if (claimArgs) {
      const existing = await peekIdempotencyClaim(db, claimArgs, Date.now());
      if (existing?.status === 'duplicate') {
        const cached = (existing.cachedResult ?? {}) as { id?: unknown };
        const cachedId = typeof cached.id === 'string' && cached.id ? cached.id : null;
        return cachedId ? { ok: true, id: cachedId } : { ok: false, error: 'IDEMPOTENCY_KEY_REUSE' };
      }
      if (existing?.status === 'reuse-error') return { ok: false, error: 'IDEMPOTENCY_KEY_REUSE' };
    }
    throw error;
  }
  if (Number(results[insertIndex]?.meta.changes ?? 0) === 0) {
    return { ok: false, error: 'REQUEST_ALREADY_PENDING' };
  }
  return { ok: true, id };
}

export async function queryAdminGaragePaymentRequestsD1(
  db: D1Db,
  status: string,
  limit = 50
): Promise<{ requests: GaragePaymentRequest[]; hasMore: boolean }> {
  const result = await db.prepare(
    'SELECT * FROM garage_package_requests WHERE status = ? ORDER BY createdAt DESC LIMIT ?'
  ).bind(status, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  return { requests: rows.slice(0, limit).map(requestFromRow), hasMore };
}

/**
 * Approval claims the request with an atomic conditional UPDATE
 * (`pending → approved` only `WHERE status = 'pending'`) BEFORE activating.
 * Exactly one approver wins (1 change); the loser gets `request-not-pending`
 * before any sale/commission write happens. If activation then fails (e.g.
 * garage was deleted or package retired between request creation and
 * approval), we revert the request back to `pending` with another CAS
 * (`approved → pending`) so an admin can retry / investigate instead of
 * being left with an "approved" request that has no sale. The revert is
 * safe because no other approver could have won the original claim.
 *
 * Activation runs WITHOUT delegate attribution: the request carries no
 * delegate identity, and the delegate spending bonus is computed from
 * `garages.createdByDelegateId` by rewardWrites.ts.
 */
export async function approveGaragePaymentRequestDoor(
  db: D1Db,
  args: { requestId: string; actorUid: string | null; idempotencyKey?: string | null }
): Promise<ActivatePackageOutcome | { status: 'request-not-found' } | { status: 'request-not-pending' }> {
  const now = Date.now();
  const requestRow = await firstRow(db, 'SELECT * FROM garage_package_requests WHERE id = ?', args.requestId);
  if (!requestRow) return { status: 'request-not-found' };

  // Atomic claim: pending → approved. 0 changes means another reviewer
  // (approve OR reject) already finalized this request.
  const claim = await db.prepare(
    "UPDATE garage_package_requests SET status = 'approved', reviewedAt = ?, reviewedBy = ? WHERE id = ? AND status = 'pending'"
  ).bind(now, args.actorUid ?? 'admin', args.requestId).run();
  if ((claim.meta.changes ?? 0) === 0) {
    // The row may have been deleted between the SELECT and the UPDATE.
    const stillThere = await firstRow(db, 'SELECT status FROM garage_package_requests WHERE id = ?', args.requestId);
    if (!stillThere) return { status: 'request-not-found' };
    return { status: 'request-not-pending' };
  }

  const outcome = await activatePackageDoor(db, {
    garageId: String(requestRow.garageId),
    packageId: String(requestRow.packageId),
    actorUid: args.actorUid,
    actorRole: 'admin',
    idempotencyKey: args.idempotencyKey,
    requestFingerprint: args.requestId
  });

  // Activation failed after we claimed the request. Revert to pending so
  // the request isn't stranded as "approved with no sale". The idempotency
  // claim inside activatePackageDoor is already cleaned up by the door
  // itself on non-ok outcomes, so a retry with the same key will re-claim cleanly.
  if (outcome.status !== 'ok') {
    await db.prepare(
      "UPDATE garage_package_requests SET status = 'pending', reviewedAt = NULL, reviewedBy = NULL WHERE id = ? AND status = 'approved'"
    ).bind(args.requestId).run();
    return outcome;
  }
  return outcome;
}

/**
 * Reject is atomic with approve: the CAS `WHERE status = 'pending'` means
 * exactly one of approve/reject wins, and the other sees
 * `request-not-pending` — a reject can never overwrite an approval whose
 * side-effects already landed.
 */
export async function rejectGaragePaymentRequestDoor(
  db: D1Db,
  args: { requestId: string; reason: string | null; actorUid: string | null }
): Promise<{ status: 'request-not-found' } | { status: 'request-not-pending' } | { status: 'ok' }> {
  const now = Date.now();
  const result = await db.prepare(
    "UPDATE garage_package_requests SET status = 'rejected', rejectionReason = ?, reviewedAt = ?, reviewedBy = ? WHERE id = ? AND status = 'pending'"
  ).bind(args.reason, now, args.actorUid ?? 'admin', args.requestId).run();
  if ((result.meta.changes ?? 0) === 0) {
    const stillThere = await firstRow(db, 'SELECT status FROM garage_package_requests WHERE id = ?', args.requestId);
    if (!stillThere) return { status: 'request-not-found' };
    return { status: 'request-not-pending' };
  }
  return { status: 'ok' };
}
