/**
 * delegate route handlers.
 *
 * Extracted from garageRoutes.ts (Wave 6c). Direct module imports
 * after the C1 part 3 dependency-injection conversion.
 */
import type { WorkerApp } from './cloudflareWorker';
import { adminDb } from './firebaseAdmin';
import { resolveDataBackend } from './dataBackend';
import { checkPinAvailabilityAcrossAllD1 } from './db/writePort/pinRepo';
import { createDelegateDoor, updateDelegateDoor, deleteDelegateDoor } from './db/writePort/delegateWrites';
import { requireWorkerAuth } from './sessionInfrastructure';
import { ValidationError, validateId, validateIdempotencyKey, validateNewPin, validateString } from './validation';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from './idempotency';
import { checkPinAvailabilityAcrossAll, deleteEntityPinInTransaction, saveEntityPinInTransaction } from './pinRepository';
import { canManageDelegates } from './domain/authorization';
import { normalizePhone } from './pinCrypto';
import { writeMaintainedAdminDelta } from './workerMaintenance';
import { withAdmin, withErrorHandler } from './routes/combinators';

export function registerDelegateRoutes(app: WorkerApp): void {

app.post('/api/delegates/create', requireWorkerAuth, withAdmin(async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const retiredField = ['commissionRate', 'commissions', 'balance', 'totalEarned']
      .find((field) => body[field] !== undefined);
    if (retiredField) {
      return c.json({ success: false, error: 'RETIRED_DELEGATE_FIELD', field: retiredField }, 400);
    }
    const { name, phone, pin } = body;

    // Idempotency: a retried delegates/create must not create a duplicate.
    const idempotencyKey = validateIdempotencyKey(
      body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key')
    );
    let requestFingerprint: string | null = null;
    if (idempotencyKey) {
      requestFingerprint = createRequestFingerprint({ name, phone });
    }

    const normName = validateString(name, 'name', { min: 2, max: 100, required: true })!;
    // Audit N9 (Phase 1, 2026-11-06): normalize phone consistently with the
    // client's normalizePhone (keeps `+`, strips other non-digits). This
    // ensures delegates created via direct API calls (without client-side
    // normalization) are stored in the same canonical form that the login
    // lookup uses.
    const normPhone = phone ? normalizePhone(phone) : '';
    const normPin = validateNewPin(pin);

    if (resolveDataBackend(c.env) === 'd1') {
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const pinCheck = await checkPinAvailabilityAcrossAllD1(c.env.DB, normPin);
      if (pinCheck.taken) {
        return c.json({
          success: false,
          error: 'PIN_ALREADY_TAKEN',
          takenBy: { name: pinCheck.name || '', role: pinCheck.role }
        }, 400);
      }
      const outcome = await createDelegateDoor(c.env.DB, {
        name: normName.trim(),
        phone: normPhone,
        pin: normPin,
        actorUid: user?.uid ?? null,
        idempotencyKey,
        requestFingerprint
      });
      if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as any) || { success: true });
      if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
      return c.json({ success: true, id: outcome.id });
    }

    const pinCheck = await checkPinAvailabilityAcrossAll(normPin);
    if (pinCheck.taken) {
      return c.json({
        success: false,
        error: 'PIN_ALREADY_TAKEN',
        takenBy: { name: pinCheck.name || '', role: pinCheck.role }
      }, 400);
    }

    const delRef = adminDb.collection('delegates').doc();
    const delId = delRef.id;

    let resultData: Record<string, any> = { success: true, id: delId };

    await adminDb.runTransaction(async (t: any) => {
      if (idempotencyKey && requestFingerprint) {
        const duplicate = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/delegates/create', user?.uid, requestFingerprint);
        if (duplicate.isDuplicate) {
          resultData = duplicate.cachedResult || resultData;
          return;
        }
      }
      await saveEntityPinInTransaction(t, 'delegates', delId, normPin);
      t.set(delRef, {
        name: normName.trim(),
        phone: normPhone,
        totalCommissionEarned: 0,
        totalRechargedAmount: 0,
        createdAt: new Date()
      });
      writeMaintainedAdminDelta(t, { totalDelegates: 1 });
      if (idempotencyKey && requestFingerprint) {
        storeIdempotencyInTransaction(t, idempotencyKey, resultData, '/api/delegates/create', user?.uid, requestFingerprint);
      }
    });

    return c.json(resultData);
  } catch (e: any) {
    console.error('[Worker Delegate] Error in create:', e);
    if (e?.message === 'PIN_ALREADY_TAKEN') return c.json({ success: false, error: 'PIN_ALREADY_TAKEN' }, 409);
    if (e instanceof ValidationError) {
      return c.json({ success: false, error: `INVALID_PIN: ${e.message}` }, e.statusCode as any);
    }
    return c.json({ success: false, error: e?.message || 'SERVER_ERROR' }, 500);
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
    if (!id || !adminDb) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    const delegateId = validateId(id, 'id', true);
    const retiredField = ['commissionRate', 'commissions', 'balance', 'totalEarned']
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
      if (resolveDataBackend(c.env) === 'd1') {
        if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
        const pinCheck = await checkPinAvailabilityAcrossAllD1(c.env.DB, normalizedPin, delegateId);
        if (pinCheck.taken) return c.json({ success: false, error: 'PIN_ALREADY_TAKEN' }, 409);
      } else {
        const pinCheck = await checkPinAvailabilityAcrossAll(normalizedPin, delegateId);
        if (pinCheck.taken) return c.json({ success: false, error: 'PIN_ALREADY_TAKEN' }, 409);
      }
    }

    const updates: Record<string, any> = { updatedAt: new Date() };
    if (name) updates.name = String(name).trim();
    // Audit N9 parity: create normalizes phone (keeps `+`, strips spaces and
    // dashes, converts Arabic-Indic digits). The update path must store the
    // same canonical form, otherwise an edited phone can no longer match the
    // canonical form the login lookup compares against.
    if (phone !== undefined) updates.phone = normalizePhone(phone);

    if (resolveDataBackend(c.env) === 'd1') {
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const outcome = await updateDelegateDoor(c.env.DB, {
        id: delegateId,
        name: name ? String(name).trim() : undefined,
        phone: phone !== undefined ? normalizePhone(phone) : undefined,
        pin: normalizedPin
      });
      if (outcome.status === 'not-found') return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 404);
      if (outcome.status === 'pin-previously-used') return c.json({ success: false, error: 'PIN_PREVIOUSLY_USED' }, 500);
      return c.json({ success: true });
    }

    const delegateRef = adminDb.collection('delegates').doc(delegateId);
    await adminDb.runTransaction(async (t: any) => {
      const delegateSnap = await t.get(delegateRef);
      if (!delegateSnap.exists) throw new Error('DELEGATE_NOT_FOUND');
      if (normalizedPin) await saveEntityPinInTransaction(t, 'delegates', delegateId, normalizedPin);
      t.update(delegateRef, updates);
    });
    return c.json({ success: true });
  } catch (e: any) {
    console.error('[Worker Delegate] Error in update:', e);
    if (e?.message === 'PIN_ALREADY_TAKEN') return c.json({ success: false, error: 'PIN_ALREADY_TAKEN' }, 409);
    if (e?.message === 'DELEGATE_NOT_FOUND') return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 404);
    if (e instanceof ValidationError) return c.json({ success: false, error: e.code }, e.statusCode as any);
    return c.json({ success: false, error: e?.message || 'SERVER_ERROR' }, 500);
  }
});

app.post('/api/delegates/delete', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  if (!canManageDelegates(user)) {
    return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
  }
  const body = await c.req.json().catch(() => ({} as Record<string, any>));
  const { id } = body;
  if (!id || !adminDb) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
  const delegateId = validateId(id, 'id', true);
  if (resolveDataBackend(c.env) === 'd1') {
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
  }
  const delegateRef = adminDb.collection('delegates').doc(delegateId);
  let missingDelegate = false;
  let unsettledCycleTotal = 0;
  await adminDb.runTransaction(async (t: any) => {
    const delegateSnap = await t.get(delegateRef);
    if (!delegateSnap.exists) {
      missingDelegate = true;
      return;
    }
    const delegateData = delegateSnap.data() || {};
    unsettledCycleTotal = Number(delegateData.totalRechargedAmount || 0);
    if (!Number.isFinite(unsettledCycleTotal) || unsettledCycleTotal !== 0) return;
    await deleteEntityPinInTransaction(t, 'delegates', delegateId);
    t.delete(delegateRef);
    // Atomically decrement the admin-summary counter inside the transaction.
    writeMaintainedAdminDelta(t, { totalDelegates: -1 });
  });
  if (missingDelegate) return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 404);
  if (!Number.isFinite(unsettledCycleTotal) || unsettledCycleTotal !== 0) {
    return c.json({
      success: false,
      error: 'DELEGATE_HAS_UNSETTLED_COMMISSION',
      unsettledCycleTotal
    }, 409);
  }

  return c.json({ success: true });
}, 'Delegate'));

}
