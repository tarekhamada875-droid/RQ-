import type { WorkerApp } from './cloudflareWorker';
import { addSubscriberDoor, renewSubscriberDoor, updateSubscriberDoor, deleteSubscriberDoor } from './db/writePort/subscriberWrites';
import { requireWorkerAuth } from './sessionInfrastructure';
import { validateId, validateDateRange, validatePlate, validateIdempotencyKey } from './validation';
import { mapDomainErrorToStatus } from './routes/helpers';
import { createRequestFingerprint } from './idempotencyKeys';
import { canManageGarageScopedData as decideGarageScope } from './domain/authorization';

export function registerSubscriberRoutes(app: WorkerApp): void {
// 8. Subscriber Lifecycle Management (CF6)

// Route 1: POST /api/subscribers/add
app.post('/api/subscribers/add', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberData } = body;
    if (!garageId || !subscriberData) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const dates = validateDateRange(subscriberData.startDate, subscriberData.endDate);
    const { plateNumber, plateRaw } = validatePlate(subscriberData.plateNumberRaw || subscriberData.plateNumber);
    const { costUnits: _costUnits, id: _id, createdAt: _createdAt, plateNumber: _clientPlate, plateNumberRaw: _clientPlateRaw, ...subscriberFields } = subscriberData;
    const subscriberId = `plate_${Buffer.from(plateRaw).toString('base64url')}`;
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberData: { ...subscriberFields, plateNumber, plateNumberRaw: plateRaw, ...dates } });

    // Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await addSubscriberDoor(c.env.DB, {
      garageId: validatedGarageId,
      subscriberId,
      subscriberFields,
      plateNumber,
      plateRaw,
      dates,
      actorUid: user?.uid || 'system',
      actorRole: callerRole,
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') return c.json({ success: true, id: (outcome.cachedResult as { id?: string } | null)?.id || subscriberId });
    if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
    return c.json({ success: true, id: outcome.id });
  } catch (e: unknown) {
    console.error('[Worker Subscribers] Error in add:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode);
  }
});

// Route 2: POST /api/subscribers/renew
app.post('/api/subscribers/renew', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberId, newDates } = body;
    if (!garageId || !subscriberId || !newDates) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const dates = validateDateRange(newDates.startDate, newDates.endDate);
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberId, newDates: dates });

    // Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await renewSubscriberDoor(c.env.DB, {
      garageId: validatedGarageId,
      subscriberId: validateId(subscriberId, 'subscriberId', true),
      dates,
      actorUid: user?.uid || 'system',
      actorRole: callerRole,
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
    if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
    if (outcome.status === 'no-op') return c.json({ success: true });
    return c.json(outcome.resultData);
  } catch (e: unknown) {
    console.error('[Worker Subscribers] Error in renew:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode);
  }
});

// Route 3: POST /api/subscribers/update
app.post('/api/subscribers/update', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberId } = body;
    const subscriberData = body.subscriberData || body.updates || {};
    if (!garageId || !subscriberId || !subscriberData) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberId, subscriberData });

    // Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await updateSubscriberDoor(c.env.DB, {
      garageId: validatedGarageId,
      subscriberId: validateId(subscriberId, 'subscriberId', true),
      subscriberData,
      actorUid: user?.uid || 'system',
      actorRole: callerRole,
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
    if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
    return c.json({ success: true });
  } catch (e: unknown) {
    console.error('[Worker Subscribers] Error in update:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode);
  }
});

// Route 4: POST /api/subscribers/delete
app.post('/api/subscribers/delete', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberId } = body;
    if (!garageId || !subscriberId) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberId });

    // Firebase erasure PR 2 batch 6 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const outcome = await deleteSubscriberDoor(c.env.DB, {
      garageId: validatedGarageId,
      subscriberId: validateId(subscriberId, 'subscriberId', true),
      actorUid: user?.uid || 'system',
      actorRole: callerRole,
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
    if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
    return c.json({ success: true });
  } catch (e: unknown) {
    console.error('[Worker Subscribers] Error in delete:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode);
  }
});

}
