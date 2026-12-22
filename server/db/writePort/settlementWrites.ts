/**
 * Settlements write port — the D1 door for POST /api/delegates/settle-account
 * (financialRoutes Handler 8). The idempotency claim/result, settlement insert,
 * delegate update, and domain event commit in one atomic D1 batch. The delegate
 * balance compare-and-swap prevents concurrent requests from settling twice.
 */
import { firstRow, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import { DELEGATE_DOC_SPEC, rowToDoc } from '../docShape';
import { atomicClaimStatement, idempotencyRecordId, peekIdempotencyClaim } from '../repos/idempotency';
import { insertDomainEventD1Stmt } from '../repos/events';

export type SettleDelegateOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'not-found' }
  | { status: 'no-unsettled-commission' }
  | { status: 'busy' }
  | { status: 'settled'; resultData: Row };

const SETTLEMENT_ENDPOINT = '/api/delegates/settle-account';

export async function settleDelegateAccountDoor(
  db: D1Db,
  args: {
    delegateId: string;
    actorUid: string | null;
    idempotencyKey?: string | null;
    requestFingerprint?: string | null;
  }
): Promise<SettleDelegateOutcome> {
  const now = new Date();
  const claimArgs = args.idempotencyKey ? {
    idempotencyKey: args.idempotencyKey,
    endpoint: SETTLEMENT_ENDPOINT,
    actorUid: args.actorUid ?? null,
    requestFingerprint: args.requestFingerprint ?? null
  } : null;
  const claimId = claimArgs ? idempotencyRecordId(claimArgs.idempotencyKey, claimArgs.endpoint, claimArgs.actorUid ?? undefined) : null;
  if (claimArgs) {
    const existing = await peekIdempotencyClaim(db, claimArgs, now.getTime());
    if (existing?.status === 'duplicate') return { status: 'duplicate', cachedResult: existing.cachedResult };
    if (existing?.status === 'reuse-error') return { status: 'reuse-error' };
  }

  const delegateRow = await firstRow(db, 'SELECT * FROM delegates WHERE id = ?', args.delegateId);
  if (!delegateRow) return { status: 'not-found' };
  const delegate = rowToDoc(delegateRow, DELEGATE_DOC_SPEC);
  const previousTotal = Number(delegate.totalRechargedAmount ?? 0);
  if (!Number.isFinite(previousTotal) || previousTotal <= 0) return { status: 'no-unsettled-commission' };

  const settlementId = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const resultData: Row = {
    success: true,
    settlementId,
    settledAt: now.toISOString(),
    previousRechargedAmount: previousTotal
  };
  const resultJson = JSON.stringify(resultData);
  const statements: D1PreparedStatement[] = [];

  if (claimId && claimArgs) {
    const claim = atomicClaimStatement(
      claimId,
      claimArgs.endpoint,
      claimArgs.actorUid,
      claimArgs.requestFingerprint,
      resultJson,
      now.getTime()
    );
    statements.push(db.prepare(claim.sql).bind(...claim.params));
  }

  const claimGuard = claimId
    ? 'AND EXISTS (SELECT 1 FROM idempotency_records WHERE id = ? AND resultJson = ?)'
    : '';
  statements.push(db.prepare(
    `UPDATE delegates SET lastSettledAt = ?, totalCommissionEarned = MAX(COALESCE(totalCommissionEarned, 0), ?), totalRechargedAmount = 0, updatedAt = ?
     WHERE id = ? AND COALESCE(totalRechargedAmount, 0) = ? ${claimGuard}`
  ).bind(
    now.getTime(), previousTotal, now.getTime(), args.delegateId, previousTotal,
    ...(claimId ? [claimId, resultJson] : [])
  ));

  const settlementStatementIndex = statements.length;
  statements.push(db.prepare(
    `INSERT INTO settlements (id, settlementId, delegateId, cutoffTime, previousCycleTotal, settledByUid, settledAt, idempotencyKey, createdAt)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`
  ).bind(
    settlementId, settlementId, args.delegateId, now.getTime(), previousTotal,
    args.actorUid ?? 'admin', now.getTime(), args.idempotencyKey ?? null, now.getTime()
  ));

  const { statement: eventStatement } = insertDomainEventD1Stmt(db, {
    garageId: 'global',
    aggregateType: 'delegate',
    aggregateId: args.delegateId,
    eventType: 'delegate_settled',
    actorUid: args.actorUid ?? 'admin',
    actorRole: 'admin',
    idempotencyKey: args.idempotencyKey ?? undefined,
    eventCollectionPath: `delegates/${args.delegateId}/events`,
    payload: {
      delegateId: args.delegateId,
      settlementId,
      previousRechargedAmount: previousTotal,
      settledAt: now.toISOString()
    }
  }, { sql: 'EXISTS (SELECT 1 FROM settlements WHERE settlementId = ?)', params: [settlementId] });
  statements.push(eventStatement);

  if (claimId) {
    statements.push(db.prepare(
      'DELETE FROM idempotency_records WHERE id = ? AND resultJson = ? AND NOT EXISTS (SELECT 1 FROM settlements WHERE settlementId = ?)'
    ).bind(claimId, resultJson, settlementId));
  }

  let results;
  try {
    results = await db.batch(statements);
  } catch (error) {
    if (claimArgs) {
      const existing = await peekIdempotencyClaim(db, claimArgs, now.getTime());
      if (existing?.status === 'duplicate') return { status: 'duplicate', cachedResult: existing.cachedResult };
      if (existing?.status === 'reuse-error') return { status: 'reuse-error' };
    }
    throw error;
  }

  if (Number(results[settlementStatementIndex]?.meta.changes ?? 0) > 0) {
    return { status: 'settled', resultData };
  }

  if (claimArgs) {
    const existing = await peekIdempotencyClaim(db, claimArgs, now.getTime());
    if (existing?.status === 'duplicate') return { status: 'duplicate', cachedResult: existing.cachedResult };
    if (existing?.status === 'reuse-error') return { status: 'reuse-error' };
  }

  const current = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', args.delegateId);
  if (!current) return { status: 'not-found' };
  const currentTotal = Number(current.totalRechargedAmount ?? 0);
  if (!Number.isFinite(currentTotal) || currentTotal <= 0) return { status: 'no-unsettled-commission' };
  return { status: 'busy' };
}
