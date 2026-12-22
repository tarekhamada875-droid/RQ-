/**
 * Settlements write port — the D1 door for POST /api/delegates/settle-account
 * (financialRoutes Handler 8). Mirrors the Firestore transaction statement by
 * statement (D1 has no interactive transactions): idempotency claim first,
 * then settlement insert + delegate reset + domain event, then the cached
 * result is stored on the claimed record.
 */
import { firstRow, type D1Db, type Row } from '../repos/rows';
import { DELEGATE_DOC_SPEC, rowToDoc } from '../docShape';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { insertDomainEventD1 } from '../repos/events';

export type SettleDelegateOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'not-found' }
  | { status: 'no-unsettled-commission' }
  | { status: 'settled'; resultData: Row };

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
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/delegates/settle-account',
      actorUid: args.actorUid ?? null,
      requestFingerprint: args.requestFingerprint ?? null
    }, now.getTime());
    if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  const delegateRow = await firstRow(db, 'SELECT * FROM delegates WHERE id = ?', args.delegateId);
  if (!delegateRow) return { status: 'not-found' };
  const delegate = rowToDoc(delegateRow, DELEGATE_DOC_SPEC);
  const previousTotal = Number(delegate.totalRechargedAmount ?? 0);
  if (!Number.isFinite(previousTotal) || previousTotal <= 0) return { status: 'no-unsettled-commission' };

  const settlementId = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  await db.prepare(
    `INSERT INTO settlements (id, settlementId, delegateId, cutoffTime, previousCycleTotal, settledByUid, settledAt, idempotencyKey, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    settlementId, settlementId, args.delegateId, now.getTime(), previousTotal,
    args.actorUid ?? 'admin', now.getTime(), args.idempotencyKey ?? null, now.getTime()
  ).run();
  await db.prepare('UPDATE delegates SET lastSettledAt = ?, totalCommissionEarned = MAX(COALESCE(totalCommissionEarned, 0), ?), totalRechargedAmount = 0, updatedAt = ? WHERE id = ?')
    .bind(now.getTime(), previousTotal, now.getTime(), args.delegateId).run();
  await insertDomainEventD1(db, {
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
  });

  const resultData: Row = {
    success: true,
    settlementId,
    settledAt: now.toISOString(),
    previousRechargedAmount: previousTotal
  };
  if (claimId) await saveIdempotencyResult(db, claimId, resultData);
  return { status: 'settled', resultData };
}
