/**
 * Handler 1: Create Garage (POST /api/garages/create).
 *
 * Body moved verbatim from server/garageRoutes.ts (audit Phase 3 file
 * split, 2026-11-19) — no logic changes.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { enforceWorkerFinancialRateLimit } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canSubmitGarageApplication } from '../domain/authorization';
import { grantTrialCredits, materializeCreditLedgerEntry } from '../domain/prepaidCreditLedger';
import { MAINTAINED_SUMMARY_VERSION, maintainedGarageSummaryRef, writeMaintainedAdminDelta } from '../workerMaintenance';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from '../idempotency';
import { computeLookupHash, normalizePhone } from '../pinCrypto';
import { checkPinAvailabilityAcrossAll, saveEntityPinInTransaction } from '../pinRepository';
import { generateUniquePin } from '../pinGeneration';
import { validateIdempotencyKey, validateNewPin, validateNumber, validateString, sanitizePayload } from '../validation';
import { getCairoDayBounds } from '../projections';
import { buildActivityLogEntry } from '../activityLogWriter';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { findGarageIdentityConflict, normalizeArabicNameKey } from '../garageIdentity';
import { resolveDataBackend } from '../dataBackend';
import { createGarageDoor } from '../db/writePort/garageCreateWrites';
import { checkPinAvailabilityAcrossAllD1 } from '../db/writePort/pinRepo';

export function registerGarageCreate(app: WorkerApp): void {
// Handler 1: Create Garage (POST /api/garages/create)
app.post('/api/garages/create', requireWorkerAuth, enforceWorkerFinancialRateLimit, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role;
    const callerUid = user?.uid;
    const callerName = user?.displayName || '';
    const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;

    if (!canSubmitGarageApplication(user)) {
      return c.json({ success: false, error: 'FORBIDDEN: Creation not permitted for role' }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const retiredCreationFields = ['billingModel', 'dailyCapacity'];
    const retiredCreationField = retiredCreationFields.find((field) => body && typeof body === 'object' && body[field] !== undefined);
    if (retiredCreationField) return c.json({ success: false, error: 'RETIRED_GARAGE_FIELD', field: retiredCreationField }, 400);
    const sanitized = sanitizePayload(body, ['name', 'phone', 'hourlyRate', 'overnightRate', 'pin', 'isTrial', 'createdByDelegateId', 'createdByDelegateName', 'referrerId', 'referrerName', 'referredByGarageId', 'referredByGarageName', 'idempotencyKey'], false);
    const { phone: rawPhone, hourlyRate: rawHourlyRate, overnightRate: rawOvernightRate, createdByDelegateId, createdByDelegateName, referrerId, referrerName, referredByGarageId, referredByGarageName } = sanitized;
    const requestedTrial = sanitized.isTrial === true
      || sanitized.isTrial === 'true'
      || sanitized.isTrial === 'on'
      || sanitized.isTrial === '1';
    if (requestedTrial && callerRole !== 'admin') {
      return c.json({ success: false, error: 'FORBIDDEN: Trial credits require Admin approval' }, 403);
    }
    const name = validateString(sanitized.name, 'name', { min: 2, max: 100, required: true })!;

    // PIN source-of-truth (delegate policy, 2026-11-15):
    //
    // - Delegate caller: PIN is generated server-side. The delegate must
    //   NEVER see or set the PIN — admin owns PIN delivery (by phone, out
    //   of band). If a delegate request includes a `pin` field, REJECT
    //   with DELEGATE_CANNOT_SET_PIN. This closes the security gap where
    //   a technical delegate could read or intercept the PIN before submit.
    //
    // - Admin caller: PIN is supplied by the admin via the admin modal.
    //   Admins are trusted to set PINs the same way they always have.
    //
    // `createdByDelegateId` is set when an admin is acting on behalf of
    // a delegate (rare admin path); we still let admin set the PIN in
    // that case, since the caller is admin.
    const isDelegateCaller = callerRole === 'delegate';
    let normPin: string;
    if (isDelegateCaller) {
      if (sanitized.pin !== undefined && sanitized.pin !== null && sanitized.pin !== '') {
        return c.json({ success: false, error: 'DELEGATE_CANNOT_SET_PIN' }, 400);
      }
      // Generate a unique PIN server-side. Availability check races are
      // handled inside the helper (retries up to 100 times, then falls
      // back to a wider random pool). Final uniqueness is re-verified
      // inside the create-garage transaction via checkPinAvailabilityAcrossAll.
      const generated = await generateUniquePin(
        async (candidate) => {
          if (d1) {
            const d1Check = await checkPinAvailabilityAcrossAllD1(d1, candidate);
            return { taken: d1Check.taken };
          }
          return checkPinAvailabilityAcrossAll(candidate);
        },
      );
      normPin = generated.pin;
    } else {
      normPin = validateNewPin(sanitized.pin);
    }
    const idempotencyKey = validateIdempotencyKey(
      sanitized.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key')
    );

    const delegateEntityId = callerRole === 'delegate' ? (user?.entityId || callerUid) : undefined;
    let requestFingerprint: string | undefined;
    if (idempotencyKey) {
      const fingerprintPayload: Record<string, unknown> = { ...sanitized };
      delete fingerprintPayload.idempotencyKey;
      delete fingerprintPayload.pin;
      fingerprintPayload.pinLookupHash = computeLookupHash(normPin);
      requestFingerprint = createRequestFingerprint({
        callerRole: callerRole || null,
        delegateEntityId: delegateEntityId || null,
        payload: fingerprintPayload
      });
    }

    if (d1) {
      let delegateQuotaDateKeyD1: string | null = null;
      let cairoDayStartMsD1: number | null = null;
      let cairoNextDayStartMsD1: number | null = null;
      if (callerRole === 'delegate' && delegateEntityId) {
        const cairoParts = new Intl.DateTimeFormat('en-US', {
          timeZone: 'Africa/Cairo',
          year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(new Date()).reduce<Record<string, string>>((acc, part) => {
          if (part.type !== 'literal') acc[part.type] = part.value;
          return acc;
        }, {});
        delegateQuotaDateKeyD1 = `${cairoParts.year}-${cairoParts.month}-${cairoParts.day}`;
        const bounds = getCairoDayBounds(delegateQuotaDateKeyD1);
        cairoDayStartMsD1 = bounds.start.getTime();
        cairoNextDayStartMsD1 = bounds.end.getTime();
      }
      const outcome = await createGarageDoor(d1, {
        name,
        phone: rawPhone ? normalizePhone(rawPhone) : '',
        hourlyRate: rawHourlyRate !== undefined
          ? validateNumber(rawHourlyRate, 'hourlyRate', { min: 0, max: 10000, required: false })
          : 0,
        overnightRate: rawOvernightRate !== undefined
          ? validateNumber(rawOvernightRate, 'overnightRate', { min: 0, max: 10000, required: false })
          : 0,
        pin: normPin,
        callerRole: callerRole || null,
        callerUid: callerUid || null,
        callerName,
        delegateEntityId: delegateEntityId ?? null,
        createdByDelegateId: createdByDelegateId ?? null,
        createdByDelegateName: createdByDelegateName ?? null,
        referrerId: referrerId ?? null,
        referrerName: referrerName ?? null,
        referredByGarageId: referredByGarageId ?? null,
        referredByGarageName: referredByGarageName ?? null,
        idempotencyKey,
        requestFingerprint: requestFingerprint ?? null,
        delegateQuotaDateKey: delegateQuotaDateKeyD1,
        cairoDayStartMs: cairoDayStartMsD1,
        cairoNextDayStartMs: cairoNextDayStartMsD1
      });
      switch (outcome.status) {
        case 'duplicate':
          return c.json((outcome.cachedResult as any) || { success: true });
        case 'reuse-error':
          throw new Error('IDEMPOTENCY_KEY_REUSE');
        case 'quota-exceeded':
          return c.json({ success: false, error: 'DELEGATE_DAILY_GARAGE_LIMIT_REACHED' }, 409);
        case 'pin-taken':
          return c.json({
            success: false,
            error: 'PIN_ALREADY_TAKEN',
            takenBy: { name: outcome.takenBy.name || '', role: outcome.takenBy.role }
          }, 400);
        case 'name-taken':
          throw new Error('GARAGE_NAME_TAKEN');
        case 'phone-taken':
          throw new Error('GARAGE_PHONE_TAKEN');
        case 'pin-previously-used':
          throw new Error('PIN_PREVIOUSLY_USED');
        case 'created':
          return c.json(outcome.resultData);
      }
    }

    const readExistingResult = async (): Promise<{ isDuplicate: boolean; cachedResult?: any }> => {
      if (!idempotencyKey) return { isDuplicate: false };
      let duplicate: { isDuplicate: boolean; cachedResult?: any } = { isDuplicate: false };
      await adminDb.runTransaction(async (t: any) => {
        duplicate = await checkIdempotencyInTransaction(
          t, idempotencyKey, '/api/garages/create', callerUid, requestFingerprint
        );
      });
      return duplicate;
    };

    const initialDuplicate = await readExistingResult();
    if (initialDuplicate.isDuplicate) return c.json(initialDuplicate.cachedResult);

    let delegateQuotaDateKey: string | undefined;
    if (callerRole === 'delegate') {
      const cairoParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Africa/Cairo',
        year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(new Date()).reduce<Record<string, string>>((acc, part) => {
        if (part.type !== 'literal') acc[part.type] = part.value;
        return acc;
      }, {});
      const cairoDateKey = `${cairoParts.year}-${cairoParts.month}-${cairoParts.day}`;
      delegateQuotaDateKey = cairoDateKey;
      const { start: cairoDayStart, end: cairoNextDayStart } = getCairoDayBounds(cairoDateKey);
      const delegateGaragesToday = await adminDb.collection('garages')
        .where('createdByDelegateId', '==', delegateEntityId)
        .where('createdAt', '>=', cairoDayStart)
        .where('createdAt', '<', cairoNextDayStart)
        .limit(3)
        .get();
      if (delegateGaragesToday.size >= 3) {
        const duplicate = await readExistingResult();
        if (duplicate.isDuplicate) return c.json(duplicate.cachedResult);
        return c.json({ success: false, error: 'DELEGATE_DAILY_GARAGE_LIMIT_REACHED' }, 409);
      }
    }

    const pinCheck = await checkPinAvailabilityAcrossAll(normPin);
    if (pinCheck.taken) {
      const duplicate = await readExistingResult();
      if (duplicate.isDuplicate) return c.json(duplicate.cachedResult);
      return c.json({
        success: false,
        error: 'PIN_ALREADY_TAKEN',
        takenBy: { name: pinCheck.name || '', role: pinCheck.role }
      }, 400);
    }

    // Audit N9 parity: store the canonical phone form (keeps `+`, strips
    // spaces/dashes, converts Arabic-Indic digits) — same as the delegate
    // routes. The login lookup compares against this canonical form, so
    // a phone saved with spaces or dashes could not log in.
    const phone = rawPhone ? normalizePhone(rawPhone) : '';
    const hourlyRateValue = rawHourlyRate !== undefined
      ? validateNumber(rawHourlyRate, 'hourlyRate', { min: 0, max: 10000, required: false })
      : 0;
    const overnightRateValue = rawOvernightRate !== undefined
      ? validateNumber(rawOvernightRate, 'overnightRate', { min: 0, max: 10000, required: false })
      : 0;
    const now = new Date();
    const billingModel = 'prepaid_credits';
    // Trial credits: admin-created garages are approved immediately, so they
    // get 50 trial credits at creation. Delegate-created garages are pending
    // and get 0 credits — the 50 trial credits are granted automatically
    // when the admin approves them later (see /api/garages/update).
    // The delegate-side trial toggle was removed from the create-garage modal.
    const isTrial = callerRole === 'admin' || (!createdByDelegateId && !sanitized.createdByDelegateId);
    const trialCreditAmount = isTrial ? 50 : 0;
    const finalDailyCapacity = 0;
    const garageRef = adminDb.collection('garages').doc();
    const garageId = garageRef.id;
    const logRef = adminDb.collection('activity_logs').doc();
    const garageDoc: Record<string, any> = {
      name: name.trim(),
      // Phase 1.3 (owner connected-audit): normalized name key used by the
      // server-side uniqueness guard in garageIdentity.ts so Alef/Teh-Marbuta
      // variants of the same name collide. Mirrors the client's
      // normalizeArabicSearch plus whitespace collapse.
      nameKey: normalizeArabicNameKey(name),
      phone,
      hourlyRate: hourlyRateValue,
      overnightRate: overnightRateValue,
      billingModel,
      status: (callerRole === 'delegate' || createdByDelegateId) ? 'pending' : 'approved',
      hasMonthlySubscribers: false,
      createdAt: now,
      isTrial,
      dailyCapacity: finalDailyCapacity,
      credits: trialCreditAmount,
      carsInside: 0,
      carsInsideCount: 0,
      todayCount: 0,
      todayRevenue: 0,
      totalRevenue: 0,
      totalAdminRevenue: 0,
      totalVehiclesOut: 0,
      totalGaragesReferredCount: 0,
      isLocked: false,
      isDeleting: false
    };

    if (callerRole === 'delegate') {
      garageDoc.createdByDelegateId = delegateEntityId;
      garageDoc.createdByDelegateName = createdByDelegateName || callerName || 'المندوب';
      garageDoc.referrerId = delegateEntityId;
      garageDoc.referrerName = referrerName || createdByDelegateName || callerName || 'المندوب';
    } else if (createdByDelegateId) {
      garageDoc.createdByDelegateId = createdByDelegateId;
      garageDoc.createdByDelegateName = createdByDelegateName || 'المندوب';
      garageDoc.referrerId = referrerId || createdByDelegateId;
      garageDoc.referrerName = referrerName || createdByDelegateName || 'المندوب';
    }

    if (referredByGarageId) {
      garageDoc.referredByGarageId = referredByGarageId;
      garageDoc.referredByGarageName = referredByGarageName || '';
    }

    const activityLog = buildActivityLogEntry({
      garageId,
      garageName: garageDoc.name,
      staffId: callerUid || null,
      staffName: callerName || 'الإدارة (إنشاء جراج)',
      actionType: 'create',
      plateNumber: 'إنشاء حساب جراج جديد (نظام الرصيد)',
      timestamp: now,
      amount: 0,
      details: {
        durationDays: 0,
        carsCount: 0,
        revenueAmount: 0,
        isTrial,
        trialCreditsGranted: trialCreditAmount
      }
    });
    const result = { success: true, id: garageId };
    let replayedResult: any;
    let isReplay = false;
    let delegateQuotaExceeded = false;

    await adminDb.runTransaction(async (t: any) => {
      if (idempotencyKey) {
        const duplicate = await checkIdempotencyInTransaction(
          t, idempotencyKey, '/api/garages/create', callerUid, requestFingerprint
        );
        if (duplicate.isDuplicate) {
          isReplay = true;
          replayedResult = duplicate.cachedResult;
          return;
        }
      }

      let delegateQuotaLockRef: any;
      if (callerRole === 'delegate' && delegateEntityId && delegateQuotaDateKey) {
        delegateQuotaLockRef = adminDb.collection('delegate_garage_creation_quota_locks')
          .doc(`${encodeURIComponent(delegateEntityId)}_${delegateQuotaDateKey}`);
        // Same-day creations by this delegate share one transactional lock.
        // Firestore retries conflicts, re-running the quota query after a concurrent commit.
        await t.get(delegateQuotaLockRef);
        const { start: cairoDayStart, end: cairoNextDayStart } = getCairoDayBounds(delegateQuotaDateKey);
        const delegateGaragesToday = await t.get(adminDb.collection('garages')
          .where('createdByDelegateId', '==', delegateEntityId)
          .where('createdAt', '>=', cairoDayStart)
          .where('createdAt', '<', cairoNextDayStart)
          .limit(3));
        if (delegateGaragesToday.size >= 3) {
          delegateQuotaExceeded = true;
          return;
        }
      }

      // Phase 1.3 (owner connected-audit): server-authoritative name/phone
      // uniqueness, INSIDE the transaction so a concurrent create with the
      // same identity is race-safe (Firestore retries on conflicting reads).
      // Legacy docs without nameKey are still caught by the exact-name
      // fallback query; delegates' phones are checked too because phone is
      // the login identity for both roles.
      const identityConflict = await findGarageIdentityConflict((q: any) => t.get(q), { name, phone });
      if (identityConflict) {
        throw new Error(identityConflict.field === 'name' ? 'GARAGE_NAME_TAKEN' : 'GARAGE_PHONE_TAKEN');
      }

      await saveEntityPinInTransaction(t, 'garages', garageId, normPin);
      t.set(garageRef, garageDoc);
      if (delegateQuotaLockRef) {
        t.set(delegateQuotaLockRef, {
          delegateId: delegateEntityId,
          dateKey: delegateQuotaDateKey,
          updatedAt: now
        }, { merge: true });
      }
      if (isTrial) {
        const trialTransition = grantTrialCredits({
          balance: 0,
          amount: trialCreditAmount,
          garageId,
          actorUid: callerUid || 'system',
          actorRole: callerRole || 'system',
          reason: 'New garage trial credit grant',
          occurredAt: now.toISOString(),
          idempotencyKey: `garage-create:${garageId}:trial`,
        });
        if (trialTransition.ok === false) throw new Error(trialTransition.error);
        const trialLedger = materializeCreditLedgerEntry(trialTransition.value.entry);
        if (trialLedger.ok === false) throw new Error(trialLedger.error);
        t.set(adminDb.doc(`credit_ledger/${trialLedger.value.entryId}`), {
          ...trialLedger.value,
          source: 'garage_creation_trial',
        });
      }
      t.set(maintainedGarageSummaryRef(garageId), {
        schemaVersion: MAINTAINED_SUMMARY_VERSION,
        garageId,
        name: garageDoc.name,
        carsInside: 0,
        // PR D (wiring audit): the total/active/expired subscriber counters
        // are retired (0 readers; the subscribers UI classifies status itself
        // on Cairo day keys), so a new garage's summary no longer seeds them.
        isTrial,
        dailyCapacity: finalDailyCapacity,
        hourlyRate: hourlyRateValue,
        createdAt: now,
        updatedAt: now
      });
      writeMaintainedAdminDelta(t, {
        totalGarages: 1,
        activeGarages: 1
      });
      t.set(logRef, activityLog);
      if (idempotencyKey) {
        storeIdempotencyInTransaction(
          t, idempotencyKey, result, '/api/garages/create', callerUid, requestFingerprint
        );
      }
    });

    if (delegateQuotaExceeded) {
      const duplicate = await readExistingResult();
      if (duplicate.isDuplicate) return c.json(duplicate.cachedResult);
      return c.json({ success: false, error: 'DELEGATE_DAILY_GARAGE_LIMIT_REACHED' }, 409);
    }

    return c.json(isReplay ? replayedResult : result);
  } catch (err: any) {
    console.error('[Worker Garage] Error creating garage:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});
}
