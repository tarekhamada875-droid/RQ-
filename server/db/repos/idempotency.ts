/**
 * Idempotency repo — D1 access for the idempotency_records table
 * (Phase 2 PR 5).
 *
 * This is the concurrency guard that replaces Firestore transactions:
 * every money-path write batch starts with an idempotency claim. The
 * claim is a single INSERT whose PRIMARY KEY conflict is the guard — a
 * concurrent duplicate either inserts first (we see the row) or loses the
 * race (0 changed rows). Fingerprint mismatch means the client reused a
 * key for a DIFFERENT request: IDEMPOTENCY_KEY_REUSE, exactly like the
 * Firestore path in server/idempotency.ts.
 *
 * Key hashing lives in server/idempotencyKeys.ts (shared with the Firestore
 * implementation) so a record exported from Firestore resolves to the same
 * id after import (migration PR 9).
 */
import { firstRow, runStmt, type D1Db, type D1PreparedStatement, type Row } from './rows';
import { IDEMPOTENCY_TTL_MS, scopedIdempotencyId } from '../../idempotencyKeys';

export type IdempotencyClaim =
  | { status: 'claimed'; id: string }
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' };

export function idempotencyRecordId(idempotencyKey: string, endpoint: string, actorUid?: string): string {
  return scopedIdempotencyId(idempotencyKey, endpoint, actorUid);
}

/**
 * Claim processing of an idempotency key. Single round trip:
 * INSERT ... ON CONFLICT(id) DO UPDATE ... WHERE the existing record has
 * expired. A non-expired existing row keeps ownership (0 changed rows ->
 * duplicate). Callers feed this statement into their write batch so the
 * claim commits atomically with the writes it guards; standalone callers
 * can `.run()` it via claimIdempotencyRecord.
 */
export function claimStatement(
  id: string,
  endpoint: string,
  actorUid: string | null,
  requestFingerprint: string | null,
  now = Date.now()
) {
  return {
    sql: `INSERT INTO idempotency_records (id, resultJson, endpoint, actorUid, requestFingerprint, createdAt, expiresAt)
          VALUES (?, NULL, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET
            resultJson = NULL,
            endpoint = excluded.endpoint,
            actorUid = excluded.actorUid,
            requestFingerprint = excluded.requestFingerprint,
            createdAt = excluded.createdAt,
            expiresAt = excluded.expiresAt
          WHERE idempotency_records.expiresAt <= ?`,
    params: [id, endpoint, actorUid, requestFingerprint, now, now + IDEMPOTENCY_TTL_MS, now]
  };
}

type IdempotencyClaimArgs = {
  idempotencyKey: string;
  endpoint: string;
  actorUid?: string | null;
  requestFingerprint?: string | null;
};

function classifyIdempotencyRow(row: Row, args: IdempotencyClaimArgs, now: number, id: string): IdempotencyClaim {
  const expiresAt = row.expiresAt === null || row.expiresAt === undefined ? null : Number(row.expiresAt);
  if (expiresAt !== null && Number.isFinite(expiresAt) && expiresAt <= now) return { status: 'claimed', id };

  const fingerprint = row.requestFingerprint === null || row.requestFingerprint === undefined ? null : String(row.requestFingerprint);
  if (args.requestFingerprint && fingerprint && fingerprint !== args.requestFingerprint) {
    return { status: 'reuse-error' };
  }
  if (row.resultJson === null || row.resultJson === undefined) {
    return { status: 'reuse-error' };
  }
  try {
    const cachedResult: unknown = JSON.parse(String(row.resultJson));
    if (cachedResult === null || cachedResult === undefined) return { status: 'reuse-error' };
    return { status: 'duplicate', cachedResult };
  } catch {
    return { status: 'reuse-error' };
  }
}

export async function claimIdempotencyRecord(
  db: D1Db,
  args: IdempotencyClaimArgs,
  now = Date.now()
): Promise<IdempotencyClaim> {
  const id = idempotencyRecordId(args.idempotencyKey, args.endpoint, args.actorUid ?? undefined);
  const claim = claimStatement(id, args.endpoint, args.actorUid ?? null, args.requestFingerprint ?? null, now);
  const changes = await runStmt(db, claim.sql, ...claim.params);
  if (changes > 0) return { status: 'claimed', id };

  const row = await firstRow(db, 'SELECT * FROM idempotency_records WHERE id = ?', id);
  if (!row) return { status: 'claimed', id };
  return classifyIdempotencyRow(row, args, now, id);
}

export async function peekIdempotencyClaim(
  db: D1Db,
  args: IdempotencyClaimArgs,
  now = Date.now()
): Promise<IdempotencyClaim | null> {
  const id = idempotencyRecordId(args.idempotencyKey, args.endpoint, args.actorUid ?? undefined);
  const row = await firstRow(db, 'SELECT * FROM idempotency_records WHERE id = ?', id);
  if (!row) return null;
  const claim = classifyIdempotencyRow(row, args, now, id);
  return claim.status === 'claimed' ? null : claim;
}

export function atomicClaimStatement(
  id: string,
  endpoint: string,
  actorUid: string | null,
  requestFingerprint: string | null,
  resultJson: string,
  now = Date.now()
) {
  return {
    sql: `INSERT INTO idempotency_records (id, resultJson, endpoint, actorUid, requestFingerprint, createdAt, expiresAt)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET
            resultJson = excluded.resultJson,
            endpoint = excluded.endpoint,
            actorUid = excluded.actorUid,
            requestFingerprint = excluded.requestFingerprint,
            createdAt = excluded.createdAt,
            expiresAt = excluded.expiresAt
          WHERE idempotency_records.expiresAt <= ?`,
    params: [id, resultJson, endpoint, actorUid, requestFingerprint, now, now + IDEMPOTENCY_TTL_MS, now]
  };
}

/** Store the operation result on the claimed record (same id space). */
export function saveIdempotencyResultStmt(db: D1Db, id: string, result: unknown): D1PreparedStatement {
  return db.prepare('UPDATE idempotency_records SET resultJson = ? WHERE id = ?')
    .bind(JSON.stringify(result ?? null), id);
}

/**
 * Drop a stale claim — one whose attempt died before saveIdempotencyResult
 * committed (resultJson IS NULL). The guard `AND resultJson IS NULL` makes
 * this safe to race: a claim that HAS a result (a completed operation) is
 * never deleted, so a concurrent duplicate keeps its cached result.
 */
export async function deleteStaleIdempotencyClaim(db: D1Db, id: string): Promise<number> {
  return runStmt(db, 'DELETE FROM idempotency_records WHERE id = ? AND resultJson IS NULL', id);
}

export async function saveIdempotencyResult(db: D1Db, id: string, result: unknown): Promise<void> {
  await saveIdempotencyResultStmt(db, id, result).run();
}

export async function deleteExpiredIdempotencyRecords(db: D1Db, now = Date.now(), limit?: number): Promise<number> {
  if (limit !== undefined && limit <= 0) return 0;
  if (limit === undefined) {
    return runStmt(db, 'DELETE FROM idempotency_records WHERE expiresAt <= ?', now);
  }
  return runStmt(
    db,
    `DELETE FROM idempotency_records WHERE id IN (
       SELECT id FROM idempotency_records
       WHERE expiresAt <= ?
       ORDER BY expiresAt, id
       LIMIT ?
     )`,
    now,
    limit
  );
}

export async function getIdempotencyRecord(db: D1Db, id: string): Promise<Row | null> {
  return firstRow(db, 'SELECT * FROM idempotency_records WHERE id = ?', id);
}
