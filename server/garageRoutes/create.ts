type GarageCreateBody = {
  name?: string;
  phone?: string;
  hourlyRate?: string | number;
  overnightRate?: string | number;
  pin?: string;
  isTrial?: boolean | string;
  createdByDelegateId?: string;
  createdByDelegateName?: string;
  referrerId?: string;
  referrerName?: string;
  referredByGarageId?: string;
  referredByGarageName?: string;
  idempotencyKey?: string;
};

/**
 * Handler 1: Create Garage (POST /api/garages/create).
 *
 * Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { enforceWorkerFinancialRateLimit } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { canSubmitGarageApplication } from '../domain/authorization';
import { createRequestFingerprint } from '../idempotencyKeys';
import { computeLookupHash, normalizePhone } from '../pinCrypto';
import { generateUniquePin } from '../pinGeneration';
import { validateIdempotencyKey, validateNewPin, validateNumber, validateString, sanitizePayload } from '../validation';
import { getCairoDayBounds } from '../projections';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { createGarageDoor } from '../db/writePort/garageCreateWrites';
import { checkPinAvailabilityAcrossAllD1 } from '../db/writePort/pinRepo';
import { getIdempotencyRecord, idempotencyRecordId } from '../db/repos/idempotency';
import { peekAtomicClaim } from '../db/writePort/atomicWrite';
import { getSessionTokenSecret } from '../sessionTokens';
import { selectGarageRates } from '../../shared/domain/garageRates';

export function registerGarageCreate(app: WorkerApp): void {
// Handler 1: Create Garage (POST /api/garages/create)
app.post('/api/garages/create', requireWorkerAuth, enforceWorkerFinancialRateLimit, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role;
    const callerUid = user?.uid;
    const callerName = user?.displayName || '';

    // Firebase erasure PR 2 batch 4 (2026-12-08): D1 is the only backend.
    const d1 = c.env.DB;
    if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);

    if (!canSubmitGarageApplication(user)) {
      return c.json({ success: false, error: 'FORBIDDEN: Creation not permitted for role' }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const retiredCreationFields = ['billingModel', 'dailyCapacity'];
    const retiredCreationField = retiredCreationFields.find((field) => body && typeof body === 'object' && body[field] !== undefined);
    if (retiredCreationField) return c.json({ success: false, error: 'RETIRED_GARAGE_FIELD', field: retiredCreationField }, 400);
    const sanitized = sanitizePayload<GarageCreateBody>(body, ['name', 'phone', 'hourlyRate', 'overnightRate', 'pin', 'isTrial', 'createdByDelegateId', 'createdByDelegateName', 'referrerId', 'referrerName', 'referredByGarageId', 'referredByGarageName', 'idempotencyKey'], false);
    const { phone: rawPhone, hourlyRate: rawHourlyRate, overnightRate: rawOvernightRate, createdByDelegateId, createdByDelegateName, referrerId, referrerName, referredByGarageId, referredByGarageName } = sanitized;
    const requestedTrial = sanitized.isTrial === true
      || sanitized.isTrial === 'true'
      || sanitized.isTrial === 'on'
      || sanitized.isTrial === '1';
    if (requestedTrial && callerRole !== 'admin') {
      return c.json({ success: false, error: 'FORBIDDEN: Trial activation requires Admin approval' }, 403);
    }
    const name = validateString(sanitized.name, 'name', { min: 2, max: 100, required: true })!;
    const hourlyRate = rawHourlyRate !== undefined
      ? validateNumber(rawHourlyRate, 'hourlyRate', { min: 0, max: 10000, required: false })
      : 0;
    const overnightRate = rawOvernightRate !== undefined
      ? validateNumber(rawOvernightRate, 'overnightRate', { min: 0, max: 10000, required: false })
      : 0;
    if (!selectGarageRates(hourlyRate, overnightRate).hasPaidRate) {
      return c.json({ success: false, error: 'GARAGE_RATE_REQUIRED' }, 400);
    }

    const isDelegateCaller = callerRole === 'delegate';
    const idempotencyKey = validateIdempotencyKey(
      sanitized.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key')
    );
    const delegateEntityId = callerRole === 'delegate' ? (user?.entityId || callerUid) : undefined;
    const fingerprintPayload: Record<string, unknown> = { ...sanitized };
    delete fingerprintPayload.idempotencyKey;
    delete fingerprintPayload.pin;
    const fingerprintForPin = (pinLookupHash: string) => createRequestFingerprint({
      callerRole: callerRole || null,
      delegateEntityId: delegateEntityId || null,
      payload: { ...fingerprintPayload, pinLookupHash }
    });
    const delegateFingerprint = createRequestFingerprint({
      callerRole: callerRole || null,
      delegateEntityId: delegateEntityId || null,
      payload: fingerprintPayload
    });
    const recordId = idempotencyKey
      ? idempotencyRecordId(idempotencyKey, '/api/garages/create', callerUid || undefined)
      : null;
    const replayResponse = (value: unknown) => c.json((value as Record<string, unknown> | null) || { success: true });

    if (isDelegateCaller && idempotencyKey && recordId) {
      const claimArgs = {
        idempotencyKey,
        endpoint: '/api/garages/create',
        actorUid: callerUid || null,
        requestFingerprint: delegateFingerprint
      };
      const existing = await peekAtomicClaim(d1, claimArgs);
      if (existing?.status === 'duplicate') return replayResponse(existing.cachedResult);
      if (existing?.status === 'reuse-error') {
        const stored = await getIdempotencyRecord(d1, recordId);
        const legacy = stored
          ? await peekAtomicClaim(d1, { ...claimArgs, requestFingerprint: null })
          : null;
        if (legacy?.status === 'duplicate' && stored) {
          const cachedResult = legacy.cachedResult as { id?: unknown } | null;
          const garageId = typeof cachedResult?.id === 'string' ? cachedResult.id : null;
          const currentPin = garageId
            ? await d1.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ? AND entityType = ?').bind(garageId, 'garages').first()
            : null;
          const retiredPins = garageId
            ? await d1.prepare('SELECT lookupHash FROM retired_pins WHERE lastEntityId = ? AND lastEntityType = ?').bind(garageId, 'garages').all()
            : null;
          const pinHashes = [
            ...(currentPin?.pinLookupHash ? [String(currentPin.pinLookupHash)] : []),
            ...((retiredPins?.results ?? []).map((row) => String(row.lookupHash)).filter(Boolean))
          ];
          if (pinHashes.some((hash) => stored.requestFingerprint === fingerprintForPin(hash))) {
            return replayResponse(cachedResult);
          }
        }
        throw new Error('IDEMPOTENCY_KEY_REUSE');
      }
    }

    let normPin: string;
    if (isDelegateCaller) {
      if (sanitized.pin !== undefined && sanitized.pin !== null && sanitized.pin !== '') {
        return c.json({ success: false, error: 'DELEGATE_CANNOT_SET_PIN' }, 400);
      }
      // Generate a unique PIN server-side. Availability check races are
      // handled inside the helper (retries up to 100 times, then falls
      // back to a wider random pool). Final uniqueness is re-verified
      // inside the create-garage D1 door.
      const generated = await generateUniquePin(
        async (candidate) => {
          const d1Check = await checkPinAvailabilityAcrossAllD1(d1, candidate);
          return { taken: d1Check.taken };
        },
      );
      normPin = generated.pin;
    } else {
      normPin = validateNewPin(sanitized.pin);
    }
    const requestFingerprint = idempotencyKey
      ? (isDelegateCaller ? delegateFingerprint : fingerprintForPin(computeLookupHash(normPin)))
      : undefined;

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
      const bounds = getCairoDayBounds(`${cairoParts.year}-${cairoParts.month}-${cairoParts.day}`);
      cairoDayStartMsD1 = bounds.start.getTime();
      cairoNextDayStartMsD1 = bounds.end.getTime();
    }

    // Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    const outcome = await createGarageDoor(d1, {
      name,
      phone: rawPhone ? normalizePhone(rawPhone) : '',
      hourlyRate,
      overnightRate,
      pin: normPin,
      pinFastSecret: getSessionTokenSecret(c.env),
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
      cairoDayStartMs: cairoDayStartMsD1,
      cairoNextDayStartMs: cairoNextDayStartMsD1
    });
    switch (outcome.status) {
      case 'duplicate':
        return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
      case 'reuse-error':
        throw new Error('IDEMPOTENCY_KEY_REUSE');
      case 'quota-exceeded':
        return c.json({ success: false, error: 'DELEGATE_DAILY_GARAGE_LIMIT_REACHED' }, 409);
      case 'pin-taken':
        return c.json({
          success: false,
          error: 'PIN_ALREADY_TAKEN',
          takenBy: { name: outcome.takenBy.name || '', role: outcome.takenBy.role }
        }, 409);
      case 'name-taken':
        throw new Error('GARAGE_NAME_TAKEN');
      case 'phone-taken':
        throw new Error('GARAGE_PHONE_TAKEN');
      case 'pin-previously-used':
        return c.json({ success: false, error: 'PIN_PREVIOUSLY_USED' }, 409);
      case 'created':
        return c.json(outcome.resultData);
    }
  } catch (err: unknown) {
    console.error('[Worker Garage] Error creating garage:', err);
    const { statusCode, message } = mapDomainErrorToStatus(err);
    return c.json({ success: false, error: message }, statusCode);
  }
});
}
