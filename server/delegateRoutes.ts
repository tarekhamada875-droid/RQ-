/**
 * delegate route handlers.
 *
 * Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import type { WorkerApp } from './cloudflareWorker';
import { checkPinAvailabilityAcrossAllD1 } from './db/writePort/pinRepo';
import { createDelegateDoor, peekCreateDelegateOutcome, updateDelegateDoor, deleteDelegateDoor } from './db/writePort/delegateWrites';
import { requireWorkerAuth } from './sessionInfrastructure';
import { ValidationError, validateId, validateIdempotencyKey, validateNewPin, validateString } from './validation';
import { createRequestFingerprint } from './idempotencyKeys';
import { canManageDelegates } from './domain/authorization';
import { normalizePhone } from './pinCrypto';
import { getSessionTokenSecret } from './sessionTokens';

/** Retired delegate body fields — rejected before any write. Shared by create and update. */
const RETIRED_DELEGATE_FIELDS = ['commissionRate', 'commissions', 'balance', 'totalEarned'] as const;
import { withAdmin, withErrorHandler } from './routes/combinators';
import type { ErrorLike } from './errors';

export function registerDelegateRoutes(app: WorkerApp): void {

app.post('/api/delegates/create', requireWorkerAuth, withAdmin(async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const retiredField = RETIRED_DELEGATE_FIELDS
      .find((field) => body[field] !== undefined);
    if (retiredField) {
      return c.json({ success: false, error: 'RETIRED_DELEGATE_FIELD', field: retiredField }, 400);
    }
    const { name, phone, pin } = body;

    const idempotencyKey = validateIdempotencyKey(
      body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key')
    );
    let requestFingerprint: string | null = null;
    if (idempotencyKey) {
      requestFingerprint = createRequestFingerprint({ name, phone });
    }

    const normName = validateString(name, 'name', { min: 2, max: 100, required: true })!;
    const normPhone = phone ? normalizePhone(phone) : '';
    const normPin = validateNewPin(pin);

    // Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const doorArgs = {
      name: normName.trim(),
      phone: normPhone,
      pin: normPin,
      pinFastSecret: getSessionTokenSecret(c.env),
      actorUid: user?.uid ?? null,
      idempotencyKey,
      requestFingerprint
    };
    const replay = await peekCreateDelegateOutcome(c.env.DB, doorArgs);
    if (replay?.status === 'duplicate') return c.json((replay.cachedResult as Record<string, unknown> | null) || { success: true });
    if (replay?.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
    const pinCheck = await checkPinAvailabilityAcrossAllD1(c.env.DB, normPin);
    if (pinCheck.taken) {
      return c.json({
        success: false,
        error: 'PIN_ALREADY_TAKEN',
        takenBy: { name: pinCheck.name || '', role: pinCheck.role }
      }, 409);
    }
    const outcome = await createDelegateDoor(c.env.DB, doorArgs);
    if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
    if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
    return c.json({ success: true, id: outcome.id });
  } catch (e: unknown) {
    console.error('[Worker Delegate] Error in create:', e);
    if ((e as ErrorLike | null | undefined)?.message === 'PIN_ALREADY_TAKEN') return c.json({ success: false, error: 'PIN_ALREADY_TAKEN' }, 409);
    if (e instanceof ValidationError) {
      return c.json({ success: false, error: `INVALID_PIN: ${e.message}` }, e.statusCode);
    }
    return c.json({ success: false, error: (e as ErrorLike | null | undefined)?.message || 'SERVER_ERROR' }, 500);
  }
}));

app.post('/api/delegates/update', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    if (!canManageDelegates(user)) {
      return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
    }
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const { id, name, phone, pin } = body;
    if (!id) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    const delegateId = validateId(id, 'id', true);
    const retiredField = RETIRED_DELEGATE_FIELDS
      .find((field) => body[field] !== undefined);
    if (retiredField) {
      return c.json({ success: false, error: 'RETIRED_DELEGATE_FIELD', field: retiredField }, 400);
    }
    const unsupportedFields = Object.keys(body).filter((field) =>
      !['id', 'name', 'phone', 'pin'].includes(field)
    );
    if (unsupportedFields.length > 0) {
      return c.json({ success: false, error: `UNSUPPORTED_FIELDS: ${unsupportedFields.join(',')}` }, 400);
    }

    const normalizedPin = pin ? validateNewPin(pin, 'newPin') : null;
    if (normalizedPin) {
      // Firebase erasure PR 2 batch 6 (2026-12-08): D1-only pin availability check.
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const pinCheck = await checkPinAvailabilityAcrossAllD1(c.env.DB, normalizedPin, delegateId);
      if (pinCheck.taken) return c.json({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: pinCheck.name || '', role: pinCheck.role } }, 409);
    }

    const updates: Record<string, any> = { updatedAt: new Date() };
    if (name) updates.name = String(name).trim();
    if (phone !== undefined) updates.phone = normalizePhone(phone);

    // Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await updateDelegateDoor(c.env.DB, {
      id: delegateId,
      name: name ? String(name).trim() : undefined,
      phone: phone !== undefined ? normalizePhone(phone) : undefined,
      pin: normalizedPin,
      pinFastSecret: getSessionTokenSecret(c.env)
    });
    if (outcome.status === 'not-found') return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 404);
    if (outcome.status === 'pin-previously-used') return c.json({ success: false, error: 'PIN_PREVIOUSLY_USED' }, 409);
    return c.json({ success: true });
  } catch (e: unknown) {
    console.error('[Worker Delegate] Error in update:', e);
    if ((e as ErrorLike | null | undefined)?.message === 'PIN_ALREADY_TAKEN') return c.json({ success: false, error: 'PIN_ALREADY_TAKEN' }, 409);
    if ((e as ErrorLike | null | undefined)?.message === 'DELEGATE_NOT_FOUND') return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 404);
    if (e instanceof ValidationError) return c.json({ success: false, error: e.code }, e.statusCode);
    return c.json({ success: false, error: (e as ErrorLike | null | undefined)?.message || 'SERVER_ERROR' }, 500);
  }
});

app.post('/api/delegates/delete', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  if (!canManageDelegates(user)) {
    return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
  }
  const body = await c.req.json().catch(() => ({} as Record<string, any>));
  const { id } = body;
  if (!id) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
  const delegateId = validateId(id, 'id', true);
  // Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
  // branch was deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const outcome = await deleteDelegateDoor(c.env.DB, delegateId);
  if (outcome.status === 'not-found') return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 404);
  if (outcome.status === 'unsettled') {
    return c.json({
      success: false,
      error: 'DELEGATE_HAS_UNSETTLED_COMMISSION',
      unsettledCycleTotal: outcome.unsettledCycleTotal
    }, 409);
  }
  return c.json({ success: true });
}, 'Delegate'));

}
