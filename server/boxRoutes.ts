/**
 * Chip-box routes — the bank counter (local-first Phase 2).
 *
 * POST /api/garages/box/cut    — turn the caller's ENTIRE wallet into one
 *                                signed box for their device (online only).
 * POST /api/garages/box/settle — hand a box back: burned list validated
 *                                against the signed total, unused chips
 *                                refund, box retires — one atomic batch.
 *
 * Scope: only the garage itself (or an admin) may cut/settle its own boxes.
 * The box token is sealed with SESSION_TOKEN_SECRET via the same HMAC
 * scheme as session tokens — no new secret, no new infrastructure.
 */

import type { WorkerApp } from './cloudflareWorker';
import { requireWorkerAuth } from './sessionInfrastructure';
import { validateId, validateIdempotencyKey, validateString, sanitizePayload } from './validation';
import { createRequestFingerprint } from './idempotencyKeys';
import { authorizeVehicleGarageScope } from './domain/authorization';
import { resolveBoxSecret } from './boxSignature';
import { cutChipBoxDoor, settleChipBoxDoor } from './db/writePort/boxWrites';

const BOX_ERROR_STATUS: Record<string, number> = {
  GARAGE_NOT_FOUND: 404,
  BOX_NOT_FOUND: 404,
  BOX_SIGNATURE_INVALID: 400,
  BURN_LIST_INVALID: 400,
  NO_CREDITS_TO_CUT: 409,
  INVALID_CHIP_COUNT: 400,
  SETTLE_REQUIRED: 409,
  INSUFFICIENT_CREDITS: 409,
  GARAGE_DELETION_IN_PROGRESS: 409,
  BOX_CLAIM_CONFLICT: 409
};

function boxErrorResponse(error: string) {
  return { success: false, error, message: error };
}

export function registerBoxRoutes(app: WorkerApp): void {
  app.post('/api/garages/box/cut', requireWorkerAuth, async (c) => {
    const user = c.get('user');
    const scope = authorizeVehicleGarageScope(user, user?.garageId || user?.entityId);
    if (scope.allowed === false) {
      return c.json(boxErrorResponse('FORBIDDEN: Role not authorized for box operations'), 403);
    }
    const garageId = scope.garageId as string;
    const secret = resolveBoxSecret(c.env);
    if (!secret) return c.json(boxErrorResponse('SESSION_TOKEN_SECRET_MISSING'), 503);

    try {
      const body = await c.req.json().catch(() => ({}));
      const sanitized = sanitizePayload(body, ['deviceId', 'idempotencyKey'], false);
      const deviceId = validateString(sanitized.deviceId, 'deviceId', { required: true, min: 1, max: 128 });
      const idempotencyKey = validateIdempotencyKey(
        sanitized.idempotencyKey || c.req.header('idempotency-key') || c.req.header('x-idempotency-key')
      );
      if (!idempotencyKey) return c.json(boxErrorResponse('IDEMPOTENCY_KEY_REQUIRED'), 400);
      if (!c.env.DB) return c.json(boxErrorResponse('D1_NOT_CONFIGURED'), 500);

      const outcome = await cutChipBoxDoor(c.env.DB, {
        garageId,
        actorUid: user?.uid || 'system',
        deviceId,
        idempotencyKey,
        requestFingerprint: createRequestFingerprint({ garageId, deviceId })
      }, secret);
      if (outcome.status === 'duplicate') return c.json({ success: true, data: outcome.cachedResult });
      if (outcome.status === 'reuse-error') return c.json(boxErrorResponse('IDEMPOTENCY_KEY_REUSE'), 409);
      if (outcome.status === 'rejected') {
        return c.json(boxErrorResponse(outcome.error), (BOX_ERROR_STATUS[outcome.error] ?? 409) as any);
      }
      return c.json({ success: true, data: outcome.resultData });
    } catch (error: any) {
      console.error('[Worker Box] cut failed:', error?.message || error);
      return c.json(boxErrorResponse('BOX_CUT_FAILED'), 500);
    }
  });

  app.post('/api/garages/box/settle', requireWorkerAuth, async (c) => {
    const user = c.get('user');
    const scope = authorizeVehicleGarageScope(user, user?.garageId || user?.entityId);
    if (scope.allowed === false) {
      return c.json(boxErrorResponse('FORBIDDEN: Role not authorized for box operations'), 403);
    }
    const garageId = scope.garageId as string;
    const secret = resolveBoxSecret(c.env);
    if (!secret) return c.json(boxErrorResponse('SESSION_TOKEN_SECRET_MISSING'), 503);

    try {
      const body = await c.req.json().catch(() => ({}));
      const sanitized = sanitizePayload(body, ['boxId', 'token', 'burned', 'idempotencyKey'], false);
      const boxId = validateId(sanitized.boxId, 'boxId', true);
      const token = validateString(sanitized.token, 'token', { required: true, min: 1, max: 4096 });
      const idempotencyKey = validateIdempotencyKey(
        sanitized.idempotencyKey || c.req.header('idempotency-key') || c.req.header('x-idempotency-key')
      );
      if (!idempotencyKey) return c.json(boxErrorResponse('IDEMPOTENCY_KEY_REQUIRED'), 400);
      if (!c.env.DB) return c.json(boxErrorResponse('D1_NOT_CONFIGURED'), 500);

      const outcome = await settleChipBoxDoor(c.env.DB, {
        garageId,
        actorUid: user?.uid || 'system',
        deviceId: 'settle',
        boxId,
        token,
        burned: sanitized.burned,
        idempotencyKey,
        requestFingerprint: createRequestFingerprint({ garageId, boxId })
      }, secret);
      if (outcome.status === 'duplicate') return c.json({ success: true, data: outcome.cachedResult });
      if (outcome.status === 'reuse-error') return c.json(boxErrorResponse('IDEMPOTENCY_KEY_REUSE'), 409);
      if (outcome.status === 'rejected') {
        return c.json(boxErrorResponse(outcome.error), (BOX_ERROR_STATUS[outcome.error] ?? 409) as any);
      }
      return c.json({ success: true, data: outcome.resultData });
    } catch (error: any) {
      console.error('[Worker Box] settle failed:', error?.message || error);
      return c.json(boxErrorResponse('BOX_SETTLE_FAILED'), 500);
    }
  });
}
