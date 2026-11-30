/**
 * creditGrant route handlers.
 *
 * Extracted from garageRoutes.ts (Wave 6c). Direct module imports
 * after the C1 part 3 dependency-injection conversion.
 */
import type { WorkerApp } from './cloudflareWorker';
import { adminDb, FieldValue } from './firebaseAdmin';
import { requireWorkerAuth, WORKER_SESSION_DEFINITIONS } from './sessionInfrastructure';
import { hashSessionId } from './auth/sessionMarkers';
import { ValidationError, validateId, validateIdempotencyKey, validateNewPin, validateNumber, validateString, sanitizePayload } from './validation';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from './idempotency';
import { checkPinAvailabilityAcrossAll, saveEntityPin } from './pinRepository';
import { checkWorkerPinRateLimit } from './workerPinRateLimiter';
import { applyCorrection, awardReferralCredits, grantPaidCredits, materializeCreditLedgerEntry } from './domain/prepaidCreditLedger';
import { canRunGarageMaintenance, canUpdateEntityPin } from './domain/authorization';
import { decideDelegateCommission, COMMISSION_AMOUNT_EGP } from './domain/delegateCommission';
import { CREDIT_AMOUNT_MAX_EGP, CREDIT_AMOUNT_MIN_EGP, CREDIT_CORRECTION_MAX_CREDITS, CREDIT_PRICE_MAX, CREDIT_PRICE_MIN } from './domain/limits';
import { roundCreditRateForStorage } from './domain/creditRateStorage';
import { recordDomainEventInTransaction } from './events';
import { mapDomainErrorToStatus } from './routes/helpers';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { parseMoneyAmount, addMoneyRounded } from './money';
import { parseFirestorePageRequest, firestorePageStartAfter, buildFirestorePage } from './firestorePagination';
import { writeMaintainedAdminDelta, MAINTAINED_SUMMARY_VERSION } from './workerMaintenance';
import { buildActivityLogEntry } from './activityLogWriter';

export function registerCreditGrantRoutes(app: WorkerApp): void {

app.post('/api/people/update-pin', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const { entityType, entityId, newPin } = body;
    if (!entityType || !entityId || !['garages', 'delegates'].includes(entityType)) {
      return c.json({ success: false, error: 'INVALID_ENTITY_TYPE' }, 400);
    }

    const normNewPin = validateNewPin(newPin, 'newPin');

    // Audit fix (2026-11-21): rate-limit PIN probing. The availability check
    // below answers "is this PIN taken anywhere, and by whom" for arbitrary
    // candidate PINs — without a limiter any authorized caller could
    // enumerate candidate PINs across all roles indefinitely and harvest
    // account owner names. Same DO limiter as /api/auth/check-pin-availability.
    // Missing binding → dev/test harness (prod config always provides it, see
    // wrangler.toml) → warn loudly and continue. Limiter ERRORED with the
    // binding present → fail closed (503): a broken limiter must not reopen
    // the enumeration channel.
    let pinProbeLimit: { allowed: true } | { allowed: false; resetAt?: number; bucket?: string } | null = null;
    const limiterNamespace = c.env?.PIN_RATE_LIMITER;
    if (!limiterNamespace) {
      console.warn('[Worker People] PIN_RATE_LIMITER binding missing — update-pin probe is running WITHOUT rate limiting (acceptable in dev/test only)');
    } else {
      try {
        pinProbeLimit = await checkWorkerPinRateLimit(
          limiterNamespace,
          user?.uid || '',
          c.req.header('cf-connecting-ip') || 'unknown',
          normNewPin
        );
      } catch (limiterError: any) {
        console.error('[Worker People] PIN rate limiter failed for update-pin:', limiterError?.message || limiterError);
        return c.json({ success: false, error: 'RATE_LIMIT_UNAVAILABLE' }, 503);
      }
    }
    if (pinProbeLimit && pinProbeLimit.allowed === false) {
      return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: pinProbeLimit.resetAt }, 429);
    }

    let targetGarageId: unknown = entityType === 'garages' ? entityId : undefined;
    if (!canUpdateEntityPin(user, entityType, targetGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Insufficient permissions' }, 403);
    }

    const pinCheck = await checkPinAvailabilityAcrossAll(normNewPin, entityId);
    if (pinCheck.taken) {
      return c.json({
        success: false,
        error: 'PIN_ALREADY_TAKEN',
        // Audit fix (2026-11-21): only admins learn WHO owns a colliding PIN
        // (they can list every account anyway). Other roles learn the
        // collision + role only — no name harvesting through PIN probing.
        // No UI consumes the name on non-admin paths (they map this error to
        // a generic 'الرمز مستخدم بالفعل' message).
        takenBy: { name: user?.role === 'admin' ? (pinCheck.name || '') : '', role: pinCheck.role }
      }, 400);
    }

    await saveEntityPin(entityType, entityId, normNewPin);

    // PIN-change kick (device-doc authority, 2026-11-13 incident): the PIN is
    // the only credential for new logins, so devices still holding an active
    // session under the OLD PIN must be signed out here, server-side. Sessions
    // live per device under {role}_sessions/{uid}/sessions/{sid}; the
    // session_index is the only uid→entity map, so query it by entityId and
    // deactivate every matching live device doc. session_index always lives at
    // the top level, so a plain collection query is used here: equality is
    // covered by the automatic collection-scope index, whereas a
    // collectionGroup query would need a manually created collection-group
    // index that does not exist (its failure used to be swallowed by this
    // best-effort catch, silently skipping the kick). This replaces the old
    // implicit kick that relied on the entity activeSessionIds marker gating
    // auth (removed — the marker is advisory bookkeeping now and no longer
    // revokes anything).
    try {
      const indexSnap = await adminDb.collection('session_index')
        .where('entityId', '==', entityId)
        .get();
      const kickNow = new Date();
      for (const indexHit of indexSnap.docs) {
        const entry = indexHit.data() || {};
        if (entry.entityCollection !== entityType || entry.isActive !== true) continue;
        if (typeof entry.uid !== 'string' || !entry.uid) continue;
        if (typeof entry.sessionHash !== 'string' || !entry.sessionHash) continue;
        const roleDefinition = WORKER_SESSION_DEFINITIONS[entry.role];
        if (!roleDefinition) continue;
        const devicesSnap = await adminDb.collection(`${roleDefinition.sessions}/${entry.uid}/sessions`).get();
        for (const deviceDoc of devicesSnap.docs) {
          if (hashSessionId(deviceDoc.id) !== entry.sessionHash) continue;
          await deviceDoc.ref.set({ isActive: false, lastActive: kickNow }, { merge: true });
          await indexHit.ref.set({ isActive: false, updatedAt: kickNow }, { merge: true });
        }
      }
    } catch (kickError: any) {
      // Best-effort: the PIN itself has already changed, so no NEW session can
      // be created with the old credential even if this sweep fails.
      console.error('[Worker People] Session kick after PIN change failed:', kickError?.message || kickError);
    }

    const targetDocRef = adminDb.collection(entityType).doc(entityId);
    const docSnap = await targetDocRef.get();
    if (docSnap.exists) {
      const data = docSnap.data() || {};
      const updates: Record<string, any> = { updatedAt: new Date() };
      if ('pin' in data) updates.pin = null;
      if ('ownerPin' in data) updates.ownerPin = null;
      if ('adminPin' in data) updates.adminPin = null;
      if ('pinLookupHash' in data) updates.pinLookupHash = null;
      await targetDocRef.set(updates, { merge: true });
    }

    return c.json({ success: true });
  } catch (e: any) {
    console.error('[Worker People] Error in update-pin:', e);
    if (e instanceof ValidationError) {
      return c.json({ success: false, error: `INVALID_NEW_PIN: ${e.message}` }, e.statusCode as any);
    }
    return c.json({ success: false, error: e?.message || 'SERVER_ERROR' }, 500);
  }
});

// Admin Announcements Routes
// Announcements endpoints removed — feature retired by owner.


// Admin Packages Routes removed — feature retired by owner.
// Credit grants now use custom amounts (50-2000 EGP) only.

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
    let granted: any = null;
    await adminDb.runTransaction(async (t: any) => {
      const { isDuplicate, cachedResult } = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/garages/:id/credit-grants', callerUid, requestFingerprint);
      if (isDuplicate) { granted = cachedResult; return; }
      const garageRef = adminDb.doc(`garages/${garageId}`);
      const garageSnap = await t.get(garageRef);
      if (!garageSnap.exists) throw new Error('GARAGE_NOT_FOUND');
      const garage = garageSnap.data() || {};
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
    let correction: any = null;
    await adminDb.runTransaction(async (t: any) => {
      const { isDuplicate, cachedResult } = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/garages/:id/credit-corrections', callerUid, requestFingerprint);
      if (isDuplicate) { correction = cachedResult; return; }
      const garageRef = adminDb.doc(`garages/${garageId}`);
      const garageSnap = await t.get(garageRef);
      if (!garageSnap.exists) throw new Error('GARAGE_NOT_FOUND');
      const garage = garageSnap.data() || {};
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

// -- Per-garage credit price (admin-only; preset-only in the UI) -------------
// Owner decision 2026-11-18: each prepaid garage can carry its own
// EGP-per-credit price, chosen by the admin from the same preset list as the
// global screen. Storage keeps the inverse (credits-per-EGP) in
// garages/{id}.creditRateOverride — mirroring system_config/global.creditRate —
// so the grant transaction keeps a single conversion formula. Clearing the
// override returns the garage to the global rate. Garages never see this
// value: they receive balance silently, exactly as before. Profile updates
// via /api/garages/update use a field whitelist + update(), so they can
// neither set nor wipe this field — this endpoint is the only writer.
app.post('/api/garages/:id/credit-rate', requireWorkerAuth, withAdmin(async (c) => {
  try {
    const garageId = validateId(c.req.param('id'), 'garageId', true);
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const sanitized = sanitizePayload(body, ['egpPerCredit', 'clear'], false);
    const garageRef = adminDb.doc(`garages/${garageId}`);
    const garageSnap = await garageRef.get();
    if (!garageSnap.exists) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
    if (garageSnap.data()?.billingModel !== 'prepaid_credits') {
      return c.json({ success: false, error: 'GARAGE_NOT_PREPAID' }, 400);
    }
    if (sanitized.clear === true) {
      // Remove the override entirely — absence is the "follows the global
      // price" state, so the garage automatically tracks future global changes.
      await garageRef.update({ creditRateOverride: FieldValue.delete(), updatedAt: new Date() });
      return c.json({ success: true, cleared: true });
    }
    const egpPerCredit = validateNumber(sanitized.egpPerCredit, 'egpPerCredit', { min: CREDIT_PRICE_MIN, max: CREDIT_PRICE_MAX });
    // P0-2 storage convention: both writers round the credits-per-EGP rate to
    // 12 decimals (see server/domain/creditRateStorage.ts).
    const creditRate = roundCreditRateForStorage(1 / egpPerCredit);
    if (!Number.isFinite(creditRate) || creditRate <= 0) {
      return c.json({ success: false, error: 'INVALID_CREDIT_RATE' }, 400);
    }
    await garageRef.update({ creditRateOverride: creditRate, updatedAt: new Date() });
    return c.json({ success: true, cleared: false, creditRate, egpPerCredit });
  } catch (error: any) {
    const { statusCode, message } = mapDomainErrorToStatus(error);
    return c.json({ success: false, error: message }, statusCode as any);
  }
}, { error: 'ADMIN_ONLY' }));

// Admin and the garage owner can inspect the same scoped, read-only credit history.
//
// PERF (owner debug audit 2026-11-17, finding F5): the recharge-history screen
// only renders `paid_grant` rows but used to download EVERY ledger kind
// (deductions, renewals, corrections, ...) — the measured response was 24KB
// with most of it discarded client-side. `?kind=` filters on the server so
// only the requested kinds cross the wire. Firestore may require a composite
// index for (garageId, kind, occurredAt); until it exists the filtered query
// can fail with FAILED_PRECONDITION, in which case we fall back to the
// original unfiltered page (correct data, just bigger) so the screen never
// breaks. The index definition is in firestore.indexes.json.
const CREDIT_LEDGER_KINDS: ReadonlySet<string> = new Set([
  'paid_grant', 'referral_award', 'trial_grant', 'regular_entry_debit',
  'subscriber_renewal_debit', 'correction_delta', 'authorized_deletion_restore',
]);

app.get('/api/garages/:id/credit-ledger', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const garageId = validateId(c.req.param('id'), 'garageId', true);
    const scopedGarage = user?.role === 'garage' && (user?.garageId === garageId || user?.entityId === garageId);
    if (user?.role !== 'admin' && !scopedGarage) return c.json({ success: false, error: 'FORBIDDEN' }, 403);
    const kindFilter = (c.req.query('kind') || '').trim();
    if (kindFilter && !CREDIT_LEDGER_KINDS.has(kindFilter)) {
      return c.json({ success: false, error: 'INVALID_LEDGER_KIND' }, 400);
    }
    const pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), `credit-ledger:${garageId}`);
    const collection = adminDb.collection('credit_ledger');
    const buildQuery = (withKind: boolean) => {
      let q = collection.where('garageId', '==', garageId);
      if (withKind) q = q.where('kind', '==', kindFilter);
      q = q.orderBy('occurredAt', 'desc').orderBy('__name__', 'desc');
      return firestorePageStartAfter(q, collection, pageRequest.cursor);
    };
    let snapshot;
    let usedKindIndex = false;
    if (kindFilter) {
      try {
        snapshot = await buildQuery(true).limit(pageRequest.pageSize + 1).get();
        usedKindIndex = true;
      } catch (indexError: any) {
        // FAILED_PRECONDITION (code 9) = composite index not built yet.
        const isIndexError = indexError?.code === 9 || /index/i.test(String(indexError?.message || ''));
        if (!isIndexError) throw indexError;
        console.warn('[credit-ledger] kind-filtered query needs the composite index yet; falling back to unfiltered page');
      }
    }
    if (!snapshot) {
      const unfiltered = collection.where('garageId', '==', garageId).orderBy('occurredAt', 'desc').orderBy('__name__', 'desc');
      const q = firestorePageStartAfter(unfiltered, collection, pageRequest.cursor);
      snapshot = await q.limit(pageRequest.pageSize + 1).get();
    }
    const page = buildFirestorePage(snapshot.docs, pageRequest, 'occurredAt');
    const entries = page.documents.map((doc: any) => {
      const row = doc.data() || {};
      const common = { id: doc.id, entryId: row.entryId, garageId: row.garageId, kind: row.kind, amount: row.amount, balanceBefore: row.balanceBefore, balanceAfter: row.balanceAfter, occurredAt: row.occurredAt };
      return user?.role === 'admin' ? { ...common, paymentAmountEgp: row.paymentAmountEgp, actorUid: row.actorUid, actorRole: row.actorRole, reason: row.reason, idempotencyKey: row.idempotencyKey, source: row.source } : common;
    }).filter((row: any) => usedKindIndex || !kindFilter || row.kind === kindFilter);
    return c.json({ success: true, data: entries, hasMore: page.hasMore, nextCursor: page.nextCursor });
  } catch (error: any) {
    const { statusCode, message } = mapDomainErrorToStatus(error);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});

// Garage Maintenance: Recalculate Cars Inside
app.post('/api/garages/recalculate-cars-inside', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { garageId } = body;
  if (!garageId || !adminDb) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);

  if (!canRunGarageMaintenance(user, 'recalculate-cars-inside')) {
    return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
  }

  // Audit N13 (Phase 4, 2026-11-06): paginate the inside-vehicles query.
  // Previously this did .where('status','==','inside').get() with no
  // limit, returning ALL inside vehicles in memory. For 1k+ inside
  // vehicles, this would OOM the Worker (128MB cap). Now pages through
  // in chunks of 450 using startAfter cursor and counts docs.
  const PAGE_SIZE = 450;
  let actualCount = 0;
  let lastDoc: any = null;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let query: any = adminDb.collection(`garages/${garageId}/vehicles`)
      .where('status', '==', 'inside')
      .orderBy('__name__')
      .limit(PAGE_SIZE);
    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }
    const pageSnap = await query.get();
    actualCount += pageSnap.docs.length;
    if (pageSnap.docs.length < PAGE_SIZE) break; // last page
    lastDoc = pageSnap.docs[pageSnap.docs.length - 1];
  }

  await adminDb.collection('garages').doc(garageId).update({ carsInside: actualCount });
  // PR C (wiring audit): the garage doc and the maintained summary are two
  // copies of the same counter, and the admin list / dashboard views prefer
  // the maintained copy — fixing only the garage doc made this correction
  // invisible where the admin actually looks. Both copies are healed now.
  await adminDb.doc(`garages/${garageId}/maintained_summary/current`).set({
    garageId,
    schemaVersion: MAINTAINED_SUMMARY_VERSION,
    carsInside: actualCount,
    updatedAt: new Date()
  }, { merge: true });
  return c.json({ success: true, count: actualCount });
}, 'CreditGrant'));

}
