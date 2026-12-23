import type { D1Db, D1PreparedStatement, D1Guard } from '../repos/rows';
import { atomicClaimStatement, idempotencyRecordId, peekIdempotencyClaim } from '../repos/idempotency';

export interface AtomicClaimArgs {
  idempotencyKey: string;
  endpoint: string;
  actorUid?: string | null;
  requestFingerprint?: string | null;
}

export type AtomicClaimOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' };

export interface AtomicClaim {
  id: string;
  resultJson: string;
  statement: D1PreparedStatement;
  guard: D1Guard;
}

const OPERATION_MARKER = '__rq_atomic_operation__';

function decodeResult(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate[OPERATION_MARKER] === 'string' && 'result' in candidate) {
    return candidate.result;
  }
  return value;
}

export async function peekAtomicClaim(
  db: D1Db,
  args: AtomicClaimArgs,
  now = Date.now()
): Promise<AtomicClaimOutcome | null> {
  const existing = await peekIdempotencyClaim(db, args, now);
  if (!existing) return null;
  if (existing.status === 'duplicate') {
    return { status: 'duplicate', cachedResult: decodeResult(existing.cachedResult) };
  }
  if (existing.status === 'reuse-error') return { status: 'reuse-error' };
  return null;
}

export function createAtomicClaim(
  db: D1Db,
  args: AtomicClaimArgs,
  result: unknown,
  now = Date.now()
): AtomicClaim {
  const id = idempotencyRecordId(args.idempotencyKey, args.endpoint, args.actorUid ?? undefined);
  const resultJson = JSON.stringify({
    [OPERATION_MARKER]: crypto.randomUUID(),
    result
  });
  const claim = atomicClaimStatement(
    id,
    args.endpoint,
    args.actorUid ?? null,
    args.requestFingerprint ?? null,
    resultJson,
    now
  );
  return {
    id,
    resultJson,
    statement: db.prepare(claim.sql).bind(...claim.params),
    guard: {
      sql: 'EXISTS (SELECT 1 FROM idempotency_records WHERE id = ? AND resultJson = ?)',
      params: [id, resultJson]
    }
  };
}

export function cleanupAtomicClaimStmt(
  db: D1Db,
  claim: AtomicClaim,
  marker: D1Guard
): D1PreparedStatement {
  return db.prepare(
    `DELETE FROM idempotency_records
     WHERE id = ? AND resultJson = ? AND NOT (${marker.sql})`
  ).bind(claim.id, claim.resultJson, ...marker.params);
}

export async function runAtomicBatch(
  db: D1Db,
  statements: D1PreparedStatement[],
  claimArgs?: AtomicClaimArgs,
  now = Date.now()
) {
  try {
    return { results: await db.batch(statements) };
  } catch (error) {
    if (claimArgs) {
      const existing = await peekAtomicClaim(db, claimArgs, now);
      if (existing) return existing;
    }
    throw error;
  }
}
