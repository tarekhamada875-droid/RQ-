/**
 * Credit-request write doors — D1 counterparts of the delegate → admin
 * credit-request flow (Phase 3 PR 7). Same contracts as
 * server/creditRequestRoutes.ts: approval grants credits at THIS garage's
 * price (override wins, global rate fallback), pays the delegate commission
 * on the rolling 30-day rule, fires the one-time referral reward with its
 * idempotent marker, feeds the O(1) admin summary, releases the
 * one-pending-request lock, and writes the garage recharge activity log.
 */
import { firstRow, runStmt, type D1Db, type Row } from '../repos/rows';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { insertLedgerEntry } from '../repos/creditLedger';
import { insertActivityLog } from '../repos/activityLogs';
import { insertDomainEventD1 } from '../repos/events';
import { getGarageDoc } from '../repos/garages';
import { getSystemConfigRow } from '../repos/systemConfig';
import { incrementAdminSummaryDelta } from './delegateWrites';
import { grantPaidCredits, materializeCreditLedgerEntry, awardReferralCredits } from '../../domain/prepaidCreditLedger';
import { creditAmountForEgpPayment, effectiveCreditRate } from '../../domain/creditRateStorage';
import { decideDelegateCommission, COMMISSION_AMOUNT_EGP } from '../../domain/delegateCommission';
import { parseMoneyAmount, addMoneyRounded } from '../../money';
import { buildActivityLogEntry, ACTIVITY_LOG_TTL_MS } from '../../activityLogWriter';

export type CreditRequestListEntry = {
  id: string;
  garageId: string | null;
  garageName: string;
  delegateId: string | null;
  delegateName: string;
  amount: number;
  status: string;
  createdAt: number;
  reviewedAt: number | null;
  rejectionReason?: string | null;
};

function toListEntry(row: Row): CreditRequestListEntry {
  const rejectionReason = typeof row.rejectionReason === 'string' ? row.rejectionReason : '';
  return {
    id: String(row.id),
    garageId: row.garageId === null || row.garageId === undefined ? null : String(row.garageId),
    garageName: row.garageName ? String(row.garageName) : '',
    delegateId: row.delegateId === null || row.delegateId === undefined ? null : String(row.delegateId),
    delegateName: row.delegateName ? String(row.delegateName) : '',
    amount: Number(row.amount || 0),
    status: row.status ? String(row.status) : 'pending',
    createdAt: Number(row.createdAt ?? Date.now()),
    reviewedAt: row.reviewedAt === null || row.reviewedAt === undefined ? null : Number(row.reviewedAt),
    ...(rejectionReason ? { rejectionReason } : {})
  };
}

export async function listDelegateCreditRequestsD1(db: D1Db, delegateId: string): Promise<CreditRequestListEntry[]> {
  const result = await db.prepare(
    'SELECT * FROM credit_requests WHERE delegateId = ? ORDER BY createdAt DESC LIMIT 50'
  ).bind(delegateId).all();
  return ((result.results || []) as Row[]).map(toListEntry);
}

/**
 * Mirrors queryAdminCreditRequests — the shared admin queue read, including
 * the per-garage credits preview (owner decision 2026-11-18).
 */
export async function queryAdminCreditRequestsD1(
  db: D1Db,
  status: 'pending' | 'approved' | 'rejected',
  pageSize: number
): Promise<{ requests: Array<CreditRequestListEntry & { creditsPreview?: number }>; hasMore: boolean }> {
  const result = await db.prepare(
    'SELECT * FROM credit_requests WHERE status = ? ORDER BY createdAt DESC LIMIT ?'
  ).bind(status, pageSize + 1).all();
  const rows = (result.results || []) as Row[];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  const requests: Array<CreditRequestListEntry & { creditsPreview?: number }> = pageRows.map(toListEntry);

  const previewGarageIds = [...new Set<string>(requests.map((r) => String(r.garageId || '')).filter(Boolean))];
  if (previewGarageIds.length) {
    const configRow = await getSystemConfigRow(db, 'global');
    for (const r of requests) {
      if (!r.garageId) continue;
      const garageRow = await firstRow(db, 'SELECT creditRateOverride FROM garages WHERE id = ?', r.garageId);
      // Audit finding 3: same resolution rule as the money paths. A corrupt
      // override fails closed — the preview is simply omitted instead of
      // silently computing with a different rate than a real grant would.
      const rateResult = effectiveCreditRate(garageRow?.creditRateOverride, configRow?.creditRate);
      if (rateResult.kind === 'ok') {
        const credits = creditAmountForEgpPayment(Number(r.amount), rateResult.rate);
        if (credits !== null) r.creditsPreview = credits;
      }
    }
  }
  return { requests, hasMore };
}

function newRequestId(): string {
  return `cr_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export interface CreateCreditRequestDoorArgs {
  garageId: string;
  amount: number;
  delegateId: string;
  delegateName: string;
  garageName: string;
}

export async function createCreditRequestDoor(
  db: D1Db,
  args: CreateCreditRequestDoorArgs
): Promise<{ status: 'created'; id: string } | { status: 'pending-exists' }> {
  // One pending request per garage at a time. The lock row's PRIMARY KEY is
  // the authoritative guard — a concurrent create collides on the insert.
  const existing = await firstRow(
    db, "SELECT id FROM credit_requests WHERE garageId = ? AND status = 'pending' LIMIT 1", args.garageId
  );
  if (existing) return { status: 'pending-exists' };

  const now = Date.now();
  const requestId = newRequestId();
  try {
    await runStmt(
      db,
      'INSERT INTO credit_request_locks (id, requestId, createdAt) VALUES (?, ?, ?)',
      args.garageId, requestId, now
    );
  } catch {
    return { status: 'pending-exists' };
  }
  await runStmt(
    db,
    `INSERT INTO credit_requests (id, garageId, garageName, delegateId, delegateName, amount, status, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    requestId, args.garageId, args.garageName, args.delegateId, args.delegateName, args.amount, now
  );
  return { status: 'created', id: requestId };
}

export interface ApproveCreditRequestDoorArgs {
  requestId: string;
  callerUid: string;
  callerDisplayName: string;
  idempotencyKey?: string | null;
}

export async function approveCreditRequestDoor(db: D1Db, args: ApproveCreditRequestDoorArgs): Promise<Row> {
  const claim = await claimIdempotencyRecord(db, {
    idempotencyKey: args.idempotencyKey || `credit-request-approve:${args.requestId}`,
    endpoint: '/api/admin/credit-requests/approve',
    actorUid: args.callerUid || null
  });
  if (claim.status === 'duplicate') {
    throw new Error('CREDIT_REQUEST_ALREADY_PROCESSED');
  }

  const requestRow = await firstRow(db, 'SELECT * FROM credit_requests WHERE id = ?', args.requestId);
  if (!requestRow) throw new Error('CREDIT_REQUEST_NOT_FOUND');
  if (requestRow.status !== 'pending') throw new Error('CREDIT_REQUEST_ALREADY_PROCESSED');
  const requestData = requestRow;

  const garageId = String(requestData.garageId || '');
  const garageDoc = await getGarageDoc(db, garageId);
  if (!garageDoc) throw new Error('GARAGE_NOT_FOUND');
  if (garageDoc.billingModel !== 'prepaid_credits') throw new Error('GARAGE_NOT_PREPAID');

  const now = new Date();
  const nowMs = now.getTime();
  const paymentAmountEgp = Number(requestData.amount);
  if (!Number.isSafeInteger(paymentAmountEgp) || paymentAmountEgp <= 0) {
    throw new Error('INVALID_CREDIT_AMOUNT');
  }
  const currentBalance = Number(garageDoc.credits ?? 0);

  const configRow = await getSystemConfigRow(db, 'global');
  const rateResult = effectiveCreditRate(garageDoc.creditRateOverride, configRow?.creditRate);
  if (rateResult.kind === 'invalid') throw new Error(rateResult.error);
  const amount = creditAmountForEgpPayment(paymentAmountEgp, rateResult.rate);
  if (amount === null) {
    throw new Error('CREDIT_AMOUNT_BELOW_MINIMUM');
  }

  const transition = grantPaidCredits({
    balance: currentBalance,
    amount,
    garageId,
    actorUid: args.callerUid,
    actorRole: 'admin',
    reason: `Credit request approved (${paymentAmountEgp} EGP for ${garageDoc.name || garageId})`,
    occurredAt: now.toISOString(),
    idempotencyKey: `credit-request-approve:${args.requestId}`,
  });
  if (transition.ok === false) throw new Error(transition.error);
  const entry = materializeCreditLedgerEntry(transition.value.entry);
  if (entry.ok === false) throw new Error(entry.error);

  const { isCommissionDue, commissionDelegateId } = decideDelegateCommission(
    paymentAmountEgp, garageDoc.createdByDelegateId as string | undefined, garageDoc.lastCommissionGrantAt as number | undefined
  );

  let nextLifetimeCommission: number | null = null;
  let nextUnsettledCommission: number | null = null;
  if (commissionDelegateId) {
    const delegateRow = await firstRow(db, 'SELECT * FROM delegates WHERE id = ?', commissionDelegateId);
    if (!delegateRow) throw new Error('DELEGATE_NOT_FOUND');
    const currentLifetime = parseMoneyAmount(delegateRow.totalCommissionEarned ?? 0) ?? 0;
    const currentUnsettled = parseMoneyAmount(delegateRow.totalRechargedAmount ?? 0) ?? 0;
    nextLifetimeCommission = parseMoneyAmount(currentLifetime + COMMISSION_AMOUNT_EGP);
    nextUnsettledCommission = parseMoneyAmount(currentUnsettled + COMMISSION_AMOUNT_EGP);
    await runStmt(
      db,
      'UPDATE delegates SET totalCommissionEarned = ?, totalRechargedAmount = ?, updatedAt = ? WHERE id = ?',
      nextLifetimeCommission, nextUnsettledCommission, nowMs, commissionDelegateId
    );
  }

  const isFirstPaidGrant = !garageDoc.firstPaidCreditGrantAt;
  const isFirstQualifyingGrant = !garageDoc.firstQualifyingGrantAt && paymentAmountEgp >= 500;
  const referrerGarageId = typeof garageDoc.referredByGarageId === 'string' ? garageDoc.referredByGarageId : '';
  let referralMarkerRow: Row | null = null;
  if (isFirstQualifyingGrant) {
    referralMarkerRow = await firstRow(db, 'SELECT * FROM credit_referral_awards WHERE id = ?', garageId);
  }
  let referrerDoc: Row | null = null;
  if (isFirstQualifyingGrant && !referralMarkerRow && referrerGarageId && referrerGarageId !== garageId) {
    referrerDoc = await getGarageDoc(db, referrerGarageId);
  }
  let referralAward: Row | null = null;
  let referralLedger: Row | null = null;
  let referralBalance: number | null = null;
  if (isFirstQualifyingGrant && !referralMarkerRow && referrerDoc && referrerDoc.billingModel === 'prepaid_credits') {
    const referralTransition = awardReferralCredits({
      balance: Number(referrerDoc.credits ?? 0),
      garageId: referrerGarageId,
      actorUid: args.callerUid,
      actorRole: 'admin',
      reason: 'First confirmed paid grant referral reward',
      occurredAt: transition.value.entry.occurredAt,
      idempotencyKey: `first_paid_grant:${garageId}`,
      referrerGarageId,
      referredGarageId: garageId,
      paidGrantConfirmed: true,
      firstPaidGrant: true,
    });
    if (referralTransition.ok === false) throw new Error(referralTransition.error);
    const materializedReward = materializeCreditLedgerEntry(referralTransition.value.entry);
    if (materializedReward.ok === false) throw new Error(materializedReward.error);
    referralLedger = materializedReward.value as unknown as Row;
    referralBalance = referralTransition.value.balance;
    referralAward = { garageId: referrerGarageId, amount: 10, entryId: materializedReward.value.entryId };
  }

  const newAdminRevenue = addMoneyRounded(garageDoc.totalAdminRevenue as number, paymentAmountEgp);
  await runStmt(
    db,
    `UPDATE garages SET credits = ?, totalAdminRevenue = ?, lastCreditGrantAt = ?,
       firstPaidCreditGrantAt = COALESCE(firstPaidCreditGrantAt, ?),
       firstQualifyingGrantAt = COALESCE(firstQualifyingGrantAt, ?),
       lastCommissionGrantAt = ?, updatedAt = ?
     WHERE id = ?`,
    transition.value.balance,
    newAdminRevenue,
    nowMs,
    isFirstPaidGrant ? nowMs : null,
    isFirstQualifyingGrant ? nowMs : null,
    isCommissionDue ? nowMs : (garageDoc.lastCommissionGrantAt instanceof Date ? garageDoc.lastCommissionGrantAt.getTime() : (garageDoc.lastCommissionGrantAt as number ?? null)),
    nowMs,
    garageId
  );

  await insertLedgerEntry(db, {
    id: entry.value.entryId,
    garageId,
    garageName: String(garageDoc.name || requestData.garageName || ''),
    kind: entry.value.kind,
    amount: entry.value.amount,
    balanceBefore: entry.value.balanceBefore,
    balanceAfter: entry.value.balanceAfter,
    actorUid: entry.value.actorUid,
    actorRole: entry.value.actorRole,
    reason: entry.value.reason,
    occurredAt: entry.value.occurredAt,
    idempotencyKey: entry.value.idempotencyKey,
    source: 'credit_request_approval',
    paymentConfirmed: true,
    paymentAmountEgp,
    extra: { entryId: entry.value.entryId }
  });

  if (commissionDelegateId && isCommissionDue) {
    await insertDomainEventD1(db, {
      garageId,
      aggregateType: 'delegate',
      aggregateId: commissionDelegateId,
      eventType: 'commission_earned',
      actorUid: args.callerUid,
      actorRole: 'admin',
      idempotencyKey: `credit-request-approve:${args.requestId}:commission`,
      payload: {
        delegateId: commissionDelegateId,
        commissionAmount: COMMISSION_AMOUNT_EGP,
        sourceCreditGrantId: entry.value.entryId,
        earnedAt: now.toISOString()
      }
    });
  }

  await runStmt(
    db,
    "UPDATE credit_requests SET status = 'approved', reviewedAt = ?, reviewedBy = ? WHERE id = ?",
    nowMs, args.callerUid, args.requestId
  );
  await runStmt(db, 'DELETE FROM credit_request_locks WHERE id = ?', garageId);

  await incrementAdminSummaryDelta(db, { totalAdminRevenue: paymentAmountEgp });

  const activityEntry = buildActivityLogEntry({
    garageId,
    garageName: garageDoc.name || String(requestData.garageName || ''),
    staffId: args.callerUid,
    staffName: args.callerDisplayName || 'Admin',
    actionType: 'credit_grant',
    timestamp: now,
    details: {
      amount,
      paymentAmountEgp,
      reason: `Credit request approved (${paymentAmountEgp} EGP for ${garageDoc.name || garageId})`,
      ledgerEntryId: entry.value.entryId,
      source: 'credit_request_approval'
    }
  });
  await insertActivityLog(db, {
    id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    garageId,
    actionType: 'credit_grant',
    timestamp: nowMs,
    expireAt: (activityEntry.expireAt instanceof Date ? activityEntry.expireAt.getTime() : Number(activityEntry.expireAt)),
    payload: {
      garageName: activityEntry.garageName,
      staffId: activityEntry.staffId,
      staffName: activityEntry.staffName,
      details: activityEntry.details
    }
  });

  if (referralLedger && referralAward && referrerDoc) {
    await runStmt(db, 'UPDATE garages SET credits = ? WHERE id = ?', referralBalance, referrerGarageId);
    const referralValue = referralLedger as unknown as {
      entryId: string; garageId: string; kind: string; amount: number; balanceBefore: number; balanceAfter: number;
      actorUid: string; actorRole: string; reason: string; occurredAt: string; idempotencyKey: string;
    };
    await insertLedgerEntry(db, {
      id: referralValue.entryId,
      garageId: referrerGarageId,
      garageName: referrerDoc.name ? String(referrerDoc.name) : null,
      kind: referralValue.kind,
      amount: referralValue.amount,
      balanceBefore: referralValue.balanceBefore,
      balanceAfter: referralValue.balanceAfter,
      actorUid: referralValue.actorUid,
      actorRole: referralValue.actorRole,
      reason: referralValue.reason,
      occurredAt: referralValue.occurredAt,
      idempotencyKey: referralValue.idempotencyKey,
      source: 'first_paid_grant_referral',
      referredGarageId: garageId,
      extra: { entryId: referralValue.entryId }
    });
    await insertActivityLog(db, {
      id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      garageId: referrerGarageId,
      actionType: 'credit_referral_award',
      timestamp: nowMs,
      expireAt: nowMs + ACTIVITY_LOG_TTL_MS,
      payload: {
        garageName: referrerDoc.name || '',
        staffId: args.callerUid,
        staffName: args.callerDisplayName || 'Admin',
        details: { referredGarageId: garageId, amount: 10, ledgerEntryId: referralValue.entryId }
      }
    });
  }
  if (isFirstQualifyingGrant && !referralMarkerRow) {
    await runStmt(
      db,
      `INSERT INTO credit_referral_awards (id, referredGarageId, referrerGarageId, ledgerEntryId, amount, status, createdAt, createdBy)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      garageId,
      garageId,
      referrerGarageId || null,
      referralLedger ? (referralLedger as unknown as { entryId: string }).entryId : null,
      referralLedger ? 10 : 0,
      referralLedger ? 'awarded' : (referrerGarageId ? 'referrer_not_prepaid' : 'no_eligible_referrer'),
      nowMs,
      args.callerUid
    );
  }

  await insertDomainEventD1(db, {
    garageId,
    aggregateType: 'credit_request',
    aggregateId: args.requestId,
    eventType: 'credit_request_approved',
    actorUid: args.callerUid,
    actorRole: 'admin',
    idempotencyKey: `credit-request-approve:${args.requestId}`,
    payload: { amount, paymentAmountEgp, delegateId: requestData.delegateId }
  });

  if (claim.status === 'claimed' && claim.id) {
    await saveIdempotencyResult(db, claim.id, {
      credits: transition.value.balance,
      creditsGranted: amount,
      paymentAmountEgp,
      commissionGranted: isCommissionDue,
      commissionAmount: isCommissionDue ? COMMISSION_AMOUNT_EGP : 0,
      referralAward
    });
  }

  return {
    credits: transition.value.balance,
    creditsGranted: amount,
    paymentAmountEgp,
    commissionGranted: isCommissionDue,
    commissionAmount: isCommissionDue ? COMMISSION_AMOUNT_EGP : 0,
    referralAward
  };
}

export async function rejectCreditRequestDoor(
  db: D1Db,
  args: { requestId: string; callerUid: string; rejectionReason?: string }
): Promise<{ status: 'rejected' }> {
  const requestRow = await firstRow(db, 'SELECT * FROM credit_requests WHERE id = ?', args.requestId);
  if (!requestRow) throw new Error('CREDIT_REQUEST_NOT_FOUND');
  if (requestRow.status !== 'pending') throw new Error('CREDIT_REQUEST_ALREADY_PROCESSED');
  const nowMs = Date.now();
  const reason = typeof args.rejectionReason === 'string' ? args.rejectionReason.trim().slice(0, 200) : '';
  await runStmt(
    db,
    'UPDATE credit_requests SET status = ?, reviewedAt = ?, reviewedBy = ?, rejectionReason = ? WHERE id = ?',
    'rejected', nowMs, args.callerUid, reason || null, args.requestId
  );
  await runStmt(db, 'DELETE FROM credit_request_locks WHERE id = ?', String(requestRow.garageId || ''));
  return { status: 'rejected' };
}
