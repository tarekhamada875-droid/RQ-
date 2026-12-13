/**
 * Credit grant/correction write doors — D1 counterparts of the admin
 * money-movement routes (Phase 3 PR 8). Same contracts as
 * server/creditGrantRoutes/creditWrites.ts: the paid grant runs at THIS
 * garage's price (override wins, global rate fallback), pays the delegate
 * commission on the rolling 30-day rule, fires the one-time referral
 * reward with its idempotent marker, feeds the O(1) admin summary, and
 * writes the audit trail; the correction moves credits outside the normal
 * grant flow without ever driving the balance negative.
 */
import { firstRow, runStmt, type D1Db, type Row } from '../repos/rows';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { insertLedgerEntry } from '../repos/creditLedger';
import { insertActivityLog } from '../repos/activityLogs';
import { insertDomainEventD1 } from '../repos/events';
import { getGarageDoc } from '../repos/garages';
import { canMutateGarageOwnedData } from '../../domain/authorization';
import { creditAmountForEgpPayment, effectiveCreditRate } from '../../domain/creditRateStorage';
import { getSystemConfigRow } from '../repos/systemConfig';
import { incrementAdminSummaryDelta } from './delegateWrites';
import { grantPaidCredits, materializeCreditLedgerEntry, awardReferralCredits, applyCorrection } from '../../domain/prepaidCreditLedger';
import { decideDelegateCommission, COMMISSION_AMOUNT_EGP } from '../../domain/delegateCommission';
import { parseMoneyAmount, addMoneyRounded } from '../../money';
import { buildActivityLogEntry, ACTIVITY_LOG_TTL_MS } from '../../activityLogWriter';

export interface GrantCreditsDoorArgs {
  garageId: string;
  paymentAmountEgp: number;
  reason: string;
  callerUid: string;
  callerDisplayName?: string | null;
  idempotencyKey: string;
  requestFingerprint?: string | null;
  now?: number;
}

export type GrantCreditsOutcome =
  | { status: 'duplicate'; cachedResult: Row | null }
  | { status: 'reuse-error' }
  | { status: 'rejected'; error: string }
  | { status: 'granted'; resultData: Row };

export async function grantCreditsDoor(
  db: D1Db,
  args: GrantCreditsDoorArgs
): Promise<GrantCreditsOutcome> {
  const nowMs = args.now ?? Date.now();
  const now = new Date(nowMs);
  const claim = await claimIdempotencyRecord(db, {
    idempotencyKey: args.idempotencyKey,
    endpoint: '/api/garages/:id/credit-grants',
    actorUid: args.callerUid || null,
    requestFingerprint: args.requestFingerprint ?? null
  }, nowMs);
  if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: (claim.cachedResult as Row) ?? null };
  if (claim.status === 'reuse-error') return { status: 'reuse-error' };

  const garageDoc = await getGarageDoc(db, args.garageId);
  if (!garageDoc) return { status: 'rejected', error: 'GARAGE_NOT_FOUND' };
  // A4 (2026-11-30): a grant during an in-progress deletion would write
  // credit_ledger and recreate maintained_summary/current after cleanup.
  if (!canMutateGarageOwnedData({ isDeleting: garageDoc.isDeleting })) return { status: 'rejected', error: 'GARAGE_DELETION_IN_PROGRESS' };
  if (garageDoc.billingModel !== 'prepaid_credits') return { status: 'rejected', error: 'GARAGE_NOT_PREPAID' };

  const isFirstPaidGrant = !garageDoc.firstPaidCreditGrantAt;
  const isFirstQualifyingGrant = !garageDoc.firstQualifyingGrantAt && args.paymentAmountEgp >= 500;
  const { isCommissionDue, commissionDelegateId } = decideDelegateCommission(
    args.paymentAmountEgp, garageDoc.createdByDelegateId as string | undefined, garageDoc.lastCommissionGrantAt as number | undefined
  );

  let nextLifetimeCommission: number | null = null;
  let nextUnsettledCommission: number | null = null;
  let commissionDelegateRow: Row | null = null;
  if (commissionDelegateId) {
    commissionDelegateRow = await firstRow(db, 'SELECT * FROM delegates WHERE id = ?', commissionDelegateId);
    if (!commissionDelegateRow) return { status: 'rejected', error: 'DELEGATE_NOT_FOUND' };
    const currentLifetime = parseMoneyAmount(commissionDelegateRow.totalCommissionEarned ?? 0);
    const currentUnsettled = parseMoneyAmount(commissionDelegateRow.totalRechargedAmount ?? 0);
    if (currentLifetime === null || currentUnsettled === null) return { status: 'rejected', error: 'INVALID_DELEGATE_COMMISSION_BALANCE' };
    nextLifetimeCommission = parseMoneyAmount(currentLifetime + COMMISSION_AMOUNT_EGP);
    nextUnsettledCommission = parseMoneyAmount(currentUnsettled + COMMISSION_AMOUNT_EGP);
    if (nextLifetimeCommission === null || nextUnsettledCommission === null) return { status: 'rejected', error: 'INVALID_DELEGATE_COMMISSION_BALANCE' };
  }

  const referrerGarageId = typeof garageDoc.referredByGarageId === 'string' ? garageDoc.referredByGarageId : '';
  let referralMarkerRow: Row | null = null;
  if (isFirstQualifyingGrant) {
    referralMarkerRow = await firstRow(db, 'SELECT * FROM credit_referral_awards WHERE id = ?', args.garageId);
  }
  let referrerDoc: Row | null = null;
  if (isFirstQualifyingGrant && !referralMarkerRow && referrerGarageId && referrerGarageId !== args.garageId) {
    referrerDoc = await getGarageDoc(db, referrerGarageId);
  }

  // 1 EGP = N credits where N = creditRate (default 1). The server is
  // authoritative for the EGP→credit conversion; a garage-level
  // creditRateOverride wins over the global system_config rate. Rounding
  // stays server-side round(EGP x rate) — it may grant up to 1 extra
  // credit, which the owner explicitly accepted.
  const configRow = await getSystemConfigRow(db, 'global');
  const rateResult = effectiveCreditRate(garageDoc.creditRateOverride, configRow?.creditRate);
  if (rateResult.kind === 'invalid') return { status: 'rejected', error: rateResult.error };
  const creditRate = rateResult.rate;
  const amount = creditAmountForEgpPayment(args.paymentAmountEgp, creditRate);
  if (amount === null) return { status: 'rejected', error: 'CREDIT_AMOUNT_BELOW_MINIMUM' };

  const transition = grantPaidCredits({
    balance: Number(garageDoc.credits ?? 0),
    amount,
    garageId: args.garageId,
    actorUid: args.callerUid,
    actorRole: 'admin',
    reason: args.reason,
    occurredAt: now.toISOString(),
    idempotencyKey: args.idempotencyKey,
  });
  if (transition.ok === false) return { status: 'rejected', error: transition.error };
  const entry = materializeCreditLedgerEntry(transition.value.entry);
  if (entry.ok === false) return { status: 'rejected', error: entry.error };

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
      idempotencyKey: `first_paid_grant:${args.garageId}`,
      referrerGarageId,
      referredGarageId: args.garageId,
      paidGrantConfirmed: true,
      firstPaidGrant: true,
    });
    if (referralTransition.ok === false) return { status: 'rejected', error: referralTransition.error };
    const materializedReward = materializeCreditLedgerEntry(referralTransition.value.entry);
    if (materializedReward.ok === false) return { status: 'rejected', error: materializedReward.error };
    referralLedger = materializedReward.value as unknown as Row;
    referralBalance = referralTransition.value.balance;
    referralAward = { garageId: referrerGarageId, amount: 10, entryId: materializedReward.value.entryId };
  }


  // Audit fix (2026-11-21): cent-rounded accumulation — raw float adds
  // drift by fractions of a cent over years of grants.
  const newAdminRevenue = addMoneyRounded(garageDoc.totalAdminRevenue as number, args.paymentAmountEgp);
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
    args.garageId
  );

  await insertLedgerEntry(db, {
    id: entry.value.entryId,
    garageId: args.garageId,
    garageName: garageDoc.name ? String(garageDoc.name) : null,
    kind: entry.value.kind,
    amount: entry.value.amount,
    balanceBefore: entry.value.balanceBefore,
    balanceAfter: entry.value.balanceAfter,
    actorUid: entry.value.actorUid,
    actorRole: entry.value.actorRole,
    reason: entry.value.reason,
    occurredAt: entry.value.occurredAt,
    idempotencyKey: entry.value.idempotencyKey,
    source: 'admin_entered_grant',
    paymentConfirmed: true,
    paymentAmountEgp: args.paymentAmountEgp,
    extra: { entryId: entry.value.entryId }
  });

  await insertDomainEventD1(db, {
    garageId: args.garageId,
    aggregateType: 'credit_grant',
    aggregateId: entry.value.entryId,
    eventType: 'prepaid_credit_grant_paid',
    actorUid: args.callerUid,
    actorRole: 'admin',
    idempotencyKey: args.idempotencyKey,
    payload: { amount: args.paymentAmountEgp, creditAmount: amount, creditLedgerEntryId: entry.value.entryId }
  });

  if (commissionDelegateId && isCommissionDue) {
    await runStmt(
      db,
      'UPDATE delegates SET totalCommissionEarned = ?, totalRechargedAmount = ?, updatedAt = ? WHERE id = ?',
      nextLifetimeCommission, nextUnsettledCommission, nowMs, commissionDelegateId
    );
    await insertDomainEventD1(db, {
      garageId: args.garageId,
      aggregateType: 'delegate',
      aggregateId: commissionDelegateId,
      eventType: 'commission_earned',
      actorUid: args.callerUid,
      actorRole: 'admin',
      // Unique per 30-day window so recurring commissions don't collide
      // with the first one. Uses the credit-grant's idempotency key as
      // the base so retries of the same grant don't double-count.
      idempotencyKey: `${args.idempotencyKey}:commission`,
      payload: {
        delegateId: commissionDelegateId,
        commissionAmount: COMMISSION_AMOUNT_EGP,
        sourceCreditGrantId: entry.value.entryId,
        earnedAt: now.toISOString()
      }
    });
  }

  const grantActivityEntry = buildActivityLogEntry({
    garageId: args.garageId,
    garageName: garageDoc.name || '',
    staffId: args.callerUid,
    staffName: args.callerDisplayName || 'Admin',
    actionType: 'credit_grant',
    timestamp: now,
    details: { amount, paymentAmountEgp: args.paymentAmountEgp, reason: args.reason, ledgerEntryId: entry.value.entryId }
  });
  await insertActivityLog(db, {
    id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    garageId: args.garageId,
    actionType: 'credit_grant',
    actorUid: args.callerUid || null,
    actorRole: 'admin',
    timestamp: nowMs,
    expireAt: (grantActivityEntry.expireAt instanceof Date ? grantActivityEntry.expireAt.getTime() : Number(grantActivityEntry.expireAt)),
    payload: {
      garageName: grantActivityEntry.garageName,
      staffId: grantActivityEntry.staffId,
      staffName: grantActivityEntry.staffName,
      details: grantActivityEntry.details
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
      referredGarageId: args.garageId,
      extra: { entryId: referralValue.entryId }
    });
    await insertActivityLog(db, {
      id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      garageId: referrerGarageId,
      actionType: 'credit_referral_award',
      actorUid: args.callerUid || null,
      actorRole: 'admin',
      timestamp: nowMs,
      expireAt: nowMs + ACTIVITY_LOG_TTL_MS,
      payload: {
        garageName: referrerDoc.name || '',
        staffId: args.callerUid,
        staffName: args.callerDisplayName || 'Admin',
        details: { referredGarageId: args.garageId, amount: 10, ledgerEntryId: referralValue.entryId }
      }
    });
  }
  if (isFirstQualifyingGrant && !referralMarkerRow) {
    await runStmt(
      db,
      `INSERT INTO credit_referral_awards (id, referredGarageId, referrerGarageId, ledgerEntryId, amount, status, createdAt, createdBy)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args.garageId,
      args.garageId,
      referrerGarageId || null,
      referralLedger ? (referralLedger as unknown as { entryId: string }).entryId : null,
      referralLedger ? 10 : 0,
      referralLedger ? 'awarded' : (referrerGarageId ? 'referrer_not_prepaid' : 'no_eligible_referrer'),
      nowMs,
      args.callerUid
    );
  }

  const granted: Row = {
    garageId: args.garageId,
    amount,
    paymentAmountEgp: args.paymentAmountEgp,
    balance: transition.value.balance,
    entryId: entry.value.entryId,
    referralAward
  };

  // Atomically increment the admin-summary counter so the next
  // admin-dashboard read is O(1) instead of a full collection scan.
  await incrementAdminSummaryDelta(db, { totalAdminRevenue: args.paymentAmountEgp });

  await saveIdempotencyResult(db, claim.id as string, granted);
  return { status: 'granted', resultData: granted };
}

export interface ApplyCorrectionDoorArgs {
  garageId: string;
  amount: number;
  reason: string;
  callerUid: string;
  callerDisplayName?: string | null;
  idempotencyKey: string;
  requestFingerprint?: string | null;
  now?: number;
}

export type ApplyCorrectionOutcome =
  | { status: 'duplicate'; cachedResult: Row | null }
  | { status: 'reuse-error' }
  | { status: 'rejected'; error: string }
  | { status: 'corrected'; resultData: Row };

export async function applyCorrectionDoor(
  db: D1Db,
  args: ApplyCorrectionDoorArgs
): Promise<ApplyCorrectionOutcome> {
  const nowMs = args.now ?? Date.now();
  const now = new Date(nowMs);
  const claim = await claimIdempotencyRecord(db, {
    idempotencyKey: args.idempotencyKey,
    endpoint: '/api/garages/:id/credit-corrections',
    actorUid: args.callerUid || null,
    requestFingerprint: args.requestFingerprint ?? null
  }, nowMs);
  if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: (claim.cachedResult as Row) ?? null };
  if (claim.status === 'reuse-error') return { status: 'reuse-error' };

  const garageDoc = await getGarageDoc(db, args.garageId);
  if (!garageDoc) return { status: 'rejected', error: 'GARAGE_NOT_FOUND' };
  // A4 (2026-11-30): a correction during an in-progress deletion would
  // write credit_ledger after cleanup has swept it.
  if (!canMutateGarageOwnedData({ isDeleting: garageDoc.isDeleting })) return { status: 'rejected', error: 'GARAGE_DELETION_IN_PROGRESS' };
  if (garageDoc.billingModel !== 'prepaid_credits') return { status: 'rejected', error: 'GARAGE_NOT_PREPAID' };

  const transition = applyCorrection({
    balance: Number(garageDoc.credits ?? 0),
    amount: args.amount,
    garageId: args.garageId,
    actorUid: args.callerUid,
    actorRole: 'admin',
    reason: args.reason,
    occurredAt: now.toISOString(),
    idempotencyKey: args.idempotencyKey
  });
  if (transition.ok === false) return { status: 'rejected', error: transition.error };
  const entry = materializeCreditLedgerEntry(transition.value.entry);
  if (entry.ok === false) return { status: 'rejected', error: entry.error };

  await runStmt(db, 'UPDATE garages SET credits = ?, updatedAt = ? WHERE id = ?', transition.value.balance, nowMs, args.garageId);
  await insertLedgerEntry(db, {
    id: entry.value.entryId,
    garageId: args.garageId,
    garageName: garageDoc.name ? String(garageDoc.name) : null,
    kind: entry.value.kind,
    amount: entry.value.amount,
    balanceBefore: entry.value.balanceBefore,
    balanceAfter: entry.value.balanceAfter,
    actorUid: entry.value.actorUid,
    actorRole: entry.value.actorRole,
    reason: entry.value.reason,
    occurredAt: entry.value.occurredAt,
    idempotencyKey: entry.value.idempotencyKey,
    source: 'admin_correction',
    extra: { entryId: entry.value.entryId }
  });

  const activityEntry = buildActivityLogEntry({
    garageId: args.garageId,
    garageName: garageDoc.name || '',
    staffId: args.callerUid,
    staffName: args.callerDisplayName || 'Admin',
    actionType: 'credit_correction',
    timestamp: now,
    details: { amount: args.amount, reason: args.reason, ledgerEntryId: entry.value.entryId }
  });
  await insertActivityLog(db, {
    id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    garageId: args.garageId,
    actionType: 'credit_correction',
    actorUid: args.callerUid || null,
    actorRole: 'admin',
    timestamp: nowMs,
    expireAt: (activityEntry.expireAt instanceof Date ? activityEntry.expireAt.getTime() : Number(activityEntry.expireAt)),
    payload: {
      garageName: activityEntry.garageName,
      staffId: activityEntry.staffId,
      staffName: activityEntry.staffName,
      details: activityEntry.details
    }
  });

  const correction: Row = {
    garageId: args.garageId,
    amount: args.amount,
    reason: args.reason,
    balance: transition.value.balance,
    entryId: entry.value.entryId
  };
  await saveIdempotencyResult(db, claim.id as string, correction);
  return { status: 'corrected', resultData: correction };
}
