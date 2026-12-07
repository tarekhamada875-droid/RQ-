/**
 * Credit money-movement routes — POST /api/garages/:id/credit-grants and
 * POST /api/garages/:id/credit-corrections. Both run inside Firestore
 * transactions with idempotency keys, domain transitions, commission/referral
 * rules, activity logs, and the admin-summary delta. Split from
 * creditGrantRoutes.ts (F1, pure moves).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateId, validateIdempotencyKey, validateNumber, validateString, sanitizePayload } from '../validation';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from '../idempotency';
import { applyCorrection, awardReferralCredits, grantPaidCredits, materializeCreditLedgerEntry } from '../domain/prepaidCreditLedger';
import { canMutateGarageOwnedData } from '../domain/authorization';
import { decideDelegateCommission, COMMISSION_AMOUNT_EGP } from '../domain/delegateCommission';
import { CREDIT_AMOUNT_MAX_EGP, CREDIT_AMOUNT_MIN_EGP, CREDIT_CORRECTION_MAX_CREDITS } from '../domain/limits';
import { recordDomainEventInTransaction } from '../events';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { withAdmin } from '../routes/combinators';
import { parseMoneyAmount, addMoneyRounded } from '../money';
import { writeMaintainedAdminDelta } from '../workerMaintenance';
import { buildActivityLogEntry } from '../activityLogWriter';
import { resolveDataBackend } from '../dataBackend';
import { grantCreditsDoor, applyCorrectionDoor } from '../db/writePort/creditGrantWrites';

export function registerCreditWriteRoutes(app: WorkerApp): void {
  // Admin confirms offline payment and explicitly grants non-expiring prepaid credits.
  // Payment references were removed by owner decision (2026-10-29): grants now take
  // just an amount + reason. The 50-2,000 EGP range is enforced. Delegate commission
  // (100 EGP once, when the first qualifying paid grant >= 500 EGP) and the
  // referral reward (10 credits to the referring garage, same trigger) still fire.
  app.post('/api/garages/:id/credit-grants', requireWorkerAuth, withAdmin(async (c) => {
    try {
      const user = c.get('user');
      const garageId = validateId(c.req.param('id'), 'garageId', true);
      const body = await c.req.json().catch(() => ({}));
      const sanitized = sanitizePayload(body, ['amount', 'paymentAmountEgp', 'paymentConfirmed', 'reason', 'idempotencyKey'], false);
      if (sanitized.paymentConfirmed !== true) return c.json({ success: false, error: 'PAYMENT_CONFIRMATION_REQUIRED' }, 400);
      const reason = validateString(sanitized.reason, 'reason', { min: 1, max: 300, required: true });
      const idempotencyKey = validateIdempotencyKey(sanitized.idempotencyKey || c.req.header('idempotency-key') || c.req.header('x-idempotency-key'));
      if (!idempotencyKey) return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' }, 400);
      if (sanitized.amount === undefined) return c.json({ success: false, error: 'CREDIT_AMOUNT_REQUIRED' }, 400);
      const paymentAmountEgp = validateNumber(sanitized.paymentAmountEgp, 'paymentAmountEgp', { min: CREDIT_AMOUNT_MIN_EGP, max: CREDIT_AMOUNT_MAX_EGP, integerOnly: true });
      const callerUid = user.uid;
      const requestFingerprint = createRequestFingerprint({ garageId, amount: sanitized.amount, paymentAmountEgp, reason });

      if (resolveDataBackend(c.env) === 'd1') {
        if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
        const outcome = await grantCreditsDoor(c.env.DB, {
          garageId,
          paymentAmountEgp,
          reason,
          callerUid,
          callerDisplayName: user.displayName || null,
          idempotencyKey,
          requestFingerprint
        });
        if (outcome.status === 'duplicate') return c.json({ success: true, data: outcome.cachedResult });
        if (outcome.status === 'reuse-error') throw new Error('IDEMPOTENCY_KEY_REUSE');
        if (outcome.status === 'rejected') throw new Error(outcome.error);
        return c.json({ success: true, data: outcome.resultData });
      }

      let granted: any = null;
      await adminDb.runTransaction(async (t: any) => {
        const { isDuplicate, cachedResult } = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/garages/:id/credit-grants', callerUid, requestFingerprint);
        if (isDuplicate) { granted = cachedResult; return; }
        const garageRef = adminDb.doc(`garages/${garageId}`);
        const garageSnap = await t.get(garageRef);
        if (!garageSnap.exists) throw new Error('GARAGE_NOT_FOUND');
        const garage = garageSnap.data() || {};
        // A4 (2026-11-30): a grant during an in-progress deletion would write
        // credit_ledger and recreate maintained_summary/current after cleanup.
        if (!canMutateGarageOwnedData(garage)) throw new Error('GARAGE_DELETION_IN_PROGRESS');
        if (garage.billingModel !== 'prepaid_credits') throw new Error('GARAGE_NOT_PREPAID');
        const isFirstPaidGrant = !garage.firstPaidCreditGrantAt;
        const isFirstQualifyingGrant = !garage.firstQualifyingGrantAt && paymentAmountEgp >= 500;
        // Delegate commission is now a rolling 30-day recurring rule, NOT one-time.
        // It fires when paymentAmountEgp >= 500 AND (no prior commission OR the last
        // commission was more than 30 days ago). Capped at 100 EGP per 30-day window
        // per garage. The referral reward (10 credits to the referrer) stays one-time
        // — it still only fires on isFirstQualifyingGrant.
        const { isCommissionDue, commissionDelegateId } = decideDelegateCommission(
          paymentAmountEgp, garage.createdByDelegateId, garage.lastCommissionGrantAt
        );
        const commissionDelegateRef = commissionDelegateId
          ? adminDb.collection('delegates').doc(commissionDelegateId)
          : null;
        const commissionDelegateSnap = commissionDelegateRef ? await t.get(commissionDelegateRef) : null;
        if (commissionDelegateRef && !commissionDelegateSnap?.exists) throw new Error('DELEGATE_NOT_FOUND');
        const commissionDelegateData = commissionDelegateSnap?.data() || {};
        const currentLifetimeCommission = commissionDelegateRef
          ? parseMoneyAmount(commissionDelegateData.totalCommissionEarned ?? 0)
          : null;
        const currentUnsettledCommission = commissionDelegateRef
          ? parseMoneyAmount(commissionDelegateData.totalRechargedAmount ?? 0)
          : null;
        if (commissionDelegateRef && (currentLifetimeCommission === null || currentUnsettledCommission === null)) {
          throw new Error('INVALID_DELEGATE_COMMISSION_BALANCE');
        }
        const nextLifetimeCommission = commissionDelegateRef
          ? parseMoneyAmount(currentLifetimeCommission! + 100)
          : null;
        const nextUnsettledCommission = commissionDelegateRef
          ? parseMoneyAmount(currentUnsettledCommission! + 100)
          : null;
        if (commissionDelegateRef && (nextLifetimeCommission === null || nextUnsettledCommission === null)) {
          throw new Error('INVALID_DELEGATE_COMMISSION_BALANCE');
        }
        const referrerGarageId = typeof garage.referredByGarageId === 'string' ? garage.referredByGarageId : '';
        const referralMarkerRef = isFirstQualifyingGrant ? adminDb.doc(`credit_referral_awards/${garageId}`) : null;
        const referralMarkerSnap = referralMarkerRef ? await t.get(referralMarkerRef) : null;
        const referrerRef = isFirstQualifyingGrant && referralMarkerRef && !referralMarkerSnap?.exists && referrerGarageId && referrerGarageId !== garageId ? adminDb.doc(`garages/${referrerGarageId}`) : null;
        const referrerSnap = referrerRef ? await t.get(referrerRef) : null;
        let amount: number;
        // ── Credit rate ────────────────────────────────────────────────────────
        // 1 EGP = N credits where N = creditRate (default 1).
        // The client-sent `amount` field is ignored — the server is authoritative
        // for the EGP→credit conversion so the admin UI doesn't need to know the
        // rate. The client only sends paymentAmountEgp; credits are derived.
        // Per-garage pricing (owner decision 2026-11-18): a garage-level
        // `creditRateOverride` (set by the admin via POST /api/garages/:id/credit-rate)
        // wins over the global system_config rate; garages without an override
        // follow the global rate. Rounding stays server-side round(EGP x rate) —
        // it may grant up to 1 extra credit, which the owner explicitly accepted.
        // The ledger entry stores the EGP and credit amounts, so the effective
        // rate stays auditable per grant even with mixed prices across garages.
        const configSnap = await t.get(adminDb.doc('system_config/global'));
        const configData = configSnap.exists ? (configSnap.data() || {}) : {};
        const creditRate = Number(garage.creditRateOverride ?? configData.creditRate ?? 1);
        if (!Number.isFinite(creditRate) || creditRate <= 0) {
          throw new Error('INVALID_CREDIT_RATE_CONFIG');
        }
        amount = Math.round(paymentAmountEgp * creditRate);
        if (!Number.isSafeInteger(amount) || amount < 1) {
          // EGP × rate rounded to less than 1 credit — rate is too low for this amount.
          throw new Error('CREDIT_AMOUNT_BELOW_MINIMUM');
        }
        const currentBalance = Number(garage.credits ?? 0);
        const transition = grantPaidCredits({ balance: currentBalance, amount, garageId, actorUid: callerUid, actorRole: 'admin', reason, occurredAt: new Date().toISOString(), idempotencyKey });
        if (transition.ok === false) throw new Error(transition.error);
        const entry = materializeCreditLedgerEntry(transition.value.entry);
        if (entry.ok === false) throw new Error(entry.error);
        let referralAward: any = null;
        let referralLedger: any = null;
        let referralTransition: any = null;
        if (isFirstQualifyingGrant && referrerRef && referrerSnap?.exists && referrerSnap.data()?.billingModel === 'prepaid_credits' && referralMarkerRef && !referralMarkerSnap?.exists) {
          const referrer = referrerSnap.data() || {};
          const rewardIdempotencyKey = `first_paid_grant:${garageId}`;
          referralTransition = awardReferralCredits({
            balance: Number(referrer.credits ?? 0),
            garageId: referrerGarageId,
            actorUid: callerUid,
            actorRole: 'admin',
            reason: 'First confirmed paid grant referral reward',
            occurredAt: transition.value.entry.occurredAt,
            idempotencyKey: rewardIdempotencyKey,
            referrerGarageId,
            referredGarageId: garageId,
            paidGrantConfirmed: true,
            firstPaidGrant: true,
          });
          if (referralTransition.ok === false) throw new Error(referralTransition.error);
          const materializedReward = materializeCreditLedgerEntry(referralTransition.value.entry);
          if (materializedReward.ok === false) throw new Error(materializedReward.error);
          referralLedger = materializedReward.value;
          referralAward = { garageId: referrerGarageId, amount: 10, entryId: referralLedger.entryId };
        }
        const now = new Date();
        // Audit fix (2026-11-21): cent-rounded accumulation — raw float adds
        // drift by fractions of a cent over years of grants.
        const newAdminRevenue = addMoneyRounded(garage.totalAdminRevenue, paymentAmountEgp);
        t.set(garageRef, {
          credits: transition.value.balance,
          totalAdminRevenue: newAdminRevenue,
          // Stamp the badge trigger on the garage doc so the client's
          // "new credit grant" notification can listen to the garage doc
          // (already subscribed for carsInside / credits) instead of running
          // a separate always-on activity_logs listener at limit 1.
          lastCreditGrantAt: now,
          ...(isFirstPaidGrant ? { firstPaidCreditGrantAt: now } : {}),
          ...(isFirstQualifyingGrant ? { firstQualifyingGrantAt: now } : {}),
          // Update lastCommissionGrantAt so the rolling 30-day window resets.
          // Only set when commission was actually due this grant.
          ...(isCommissionDue ? { lastCommissionGrantAt: now } : {})
        }, { merge: true });
        t.set(adminDb.doc(`credit_ledger/${entry.value.entryId}`), { ...entry.value, source: 'admin_entered_grant', paymentConfirmed: true, paymentAmountEgp, garageName: garage.name || '' });
        recordDomainEventInTransaction(t, adminDb, {
          garageId,
          aggregateType: 'credit_grant',
          aggregateId: entry.value.entryId,
          eventType: 'prepaid_credit_grant_paid',
          actorUid: callerUid,
          actorRole: 'admin',
          idempotencyKey,
          payload: { amount: paymentAmountEgp, creditAmount: amount, creditLedgerEntryId: entry.value.entryId }
        });
        if (commissionDelegateRef && commissionDelegateId) {
          t.update(commissionDelegateRef, {
            totalCommissionEarned: nextLifetimeCommission,
            totalRechargedAmount: nextUnsettledCommission,
            updatedAt: now
          });
          recordDomainEventInTransaction(t, adminDb, {
            garageId,
            aggregateType: 'delegate',
            aggregateId: commissionDelegateId,
            eventType: 'commission_earned',
            actorUid: callerUid,
            actorRole: 'admin',
            // Unique per 30-day window so recurring commissions don't collide
            // with the first one. Uses the credit-grant's idempotency key as
            // the base so retries of the same grant don't double-count.
            idempotencyKey: `${idempotencyKey}:commission`,
            payload: {
              delegateId: commissionDelegateId,
              commissionAmount: COMMISSION_AMOUNT_EGP,
              sourceCreditGrantId: entry.value.entryId,
              earnedAt: now.toISOString()
            }
          });
        }
        t.set(adminDb.collection('activity_logs').doc(), buildActivityLogEntry({ garageId, garageName: garage.name || '', staffId: callerUid, staffName: user.displayName || 'Admin', actionType: 'credit_grant', timestamp: new Date(), details: { amount, paymentAmountEgp, reason, ledgerEntryId: entry.value.entryId } }));
        if (referralLedger && referralAward && referrerRef && referralMarkerRef) {
          t.set(referrerRef, { credits: referralTransition.value.balance }, { merge: true });
          t.set(adminDb.doc(`credit_ledger/${referralLedger.entryId}`), { ...referralLedger, source: 'first_paid_grant_referral', referredGarageId: garageId });
          t.set(adminDb.collection('activity_logs').doc(), buildActivityLogEntry({ garageId: referrerGarageId, garageName: referrerSnap.data()?.name || '', staffId: callerUid, staffName: user.displayName || 'Admin', actionType: 'credit_referral_award', timestamp: new Date(), details: { referredGarageId: garageId, amount: 10, ledgerEntryId: referralLedger.entryId } }));
        }
        if (isFirstQualifyingGrant && referralMarkerRef && !referralMarkerSnap?.exists) {
          t.set(referralMarkerRef, {
            referredGarageId: garageId,
            referrerGarageId: referrerGarageId || null,
            ledgerEntryId: referralLedger?.entryId || null,
            amount: referralLedger ? 10 : 0,
            status: referralLedger ? 'awarded' : (referrerGarageId ? 'referrer_not_prepaid' : 'no_eligible_referrer'),
            createdAt: now,
            createdBy: callerUid,
          });
        }
        granted = { garageId, amount, paymentAmountEgp, balance: transition.value.balance, entryId: entry.value.entryId, referralAward };
        storeIdempotencyInTransaction(t, idempotencyKey, granted, '/api/garages/:id/credit-grants', callerUid, requestFingerprint);
        // Atomically increment the admin-summary counter inside the transaction
        // so the next admin-dashboard read is O(1) instead of a full collection scan.
        writeMaintainedAdminDelta(t, { totalAdminRevenue: paymentAmountEgp });
      });
      return c.json({ success: true, data: granted });
    } catch (error: any) {
      if (error?.message === 'DELEGATE_NOT_FOUND' || error?.message === 'INVALID_DELEGATE_COMMISSION_BALANCE') {
        return c.json({ success: false, error: error.message }, 409);
      }
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  }, { error: 'ADMIN_ONLY' }));

  // Admin credit correction: adds or removes credits from a garage outside the
  // normal 50-2,000 EGP grant flow, for fixing mistakes. Positive amount adds,
  // negative amount removes (cannot drive balance below zero). A typed reason is
  // required and recorded in the ledger as kind='correction_delta'.
  app.post('/api/garages/:id/credit-corrections', requireWorkerAuth, withAdmin(async (c) => {
    try {
      const user = c.get('user');
      const garageId = validateId(c.req.param('id'), 'garageId', true);
      const body = await c.req.json().catch(() => ({}));
      const sanitized = sanitizePayload(body, ['amount', 'reason', 'idempotencyKey'], false);
      const reason = validateString(sanitized.reason, 'reason', { min: 1, max: 300, required: true });
      const idempotencyKey = validateIdempotencyKey(sanitized.idempotencyKey || c.req.header('idempotency-key') || c.req.header('x-idempotency-key'));
      if (!idempotencyKey) return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' }, 400);
      if (sanitized.amount === undefined) return c.json({ success: false, error: 'CREDIT_AMOUNT_REQUIRED' }, 400);
      // Allow any non-zero integer amount, positive or negative, within a sane bound.
      const amount = validateNumber(sanitized.amount, 'amount', { min: -CREDIT_CORRECTION_MAX_CREDITS, max: CREDIT_CORRECTION_MAX_CREDITS, integerOnly: true });
      if (amount === 0) return c.json({ success: false, error: 'INVALID_CREDIT_AMOUNT' }, 400);
      const callerUid = user.uid;
      const requestFingerprint = createRequestFingerprint({ garageId, amount, reason, kind: 'correction' });

      if (resolveDataBackend(c.env) === 'd1') {
        if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
        const outcome = await applyCorrectionDoor(c.env.DB, {
          garageId,
          amount,
          reason,
          callerUid,
          callerDisplayName: user.displayName || null,
          idempotencyKey,
          requestFingerprint
        });
        if (outcome.status === 'duplicate') return c.json({ success: true, data: outcome.cachedResult });
        if (outcome.status === 'reuse-error') throw new Error('IDEMPOTENCY_KEY_REUSE');
        if (outcome.status === 'rejected') throw new Error(outcome.error);
        return c.json({ success: true, data: outcome.resultData });
      }

      let correction: any = null;
      await adminDb.runTransaction(async (t: any) => {
        const { isDuplicate, cachedResult } = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/garages/:id/credit-corrections', callerUid, requestFingerprint);
        if (isDuplicate) { correction = cachedResult; return; }
        const garageRef = adminDb.doc(`garages/${garageId}`);
        const garageSnap = await t.get(garageRef);
        if (!garageSnap.exists) throw new Error('GARAGE_NOT_FOUND');
        const garage = garageSnap.data() || {};
        // A4 (2026-11-30): a correction during an in-progress deletion would
        // write credit_ledger after cleanup has swept it.
        if (!canMutateGarageOwnedData(garage)) throw new Error('GARAGE_DELETION_IN_PROGRESS');
        if (garage.billingModel !== 'prepaid_credits') throw new Error('GARAGE_NOT_PREPAID');
        const currentBalance = Number(garage.credits ?? 0);
        const transition = applyCorrection({ balance: currentBalance, amount, garageId, actorUid: callerUid, actorRole: 'admin', reason, occurredAt: new Date().toISOString(), idempotencyKey });
        if (transition.ok === false) throw new Error(transition.error);
        const entry = materializeCreditLedgerEntry(transition.value.entry);
        if (entry.ok === false) throw new Error(entry.error);
        t.set(garageRef, { credits: transition.value.balance }, { merge: true });
        t.set(adminDb.doc(`credit_ledger/${entry.value.entryId}`), { ...entry.value, source: 'admin_correction' });
        t.set(adminDb.collection('activity_logs').doc(), buildActivityLogEntry({ garageId, garageName: garage.name || '', staffId: callerUid, staffName: user.displayName || 'Admin', actionType: 'credit_correction', timestamp: new Date(), details: { amount, reason, ledgerEntryId: entry.value.entryId } }));
        correction = { garageId, amount, reason, balance: transition.value.balance, entryId: entry.value.entryId };
        storeIdempotencyInTransaction(t, idempotencyKey, correction, '/api/garages/:id/credit-corrections', callerUid, requestFingerprint);
      });
      return c.json({ success: true, data: correction });
    } catch (error: any) {
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  }, { error: 'ADMIN_ONLY' }));
}
