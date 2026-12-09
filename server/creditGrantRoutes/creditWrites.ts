/**
 * Credit money-movement routes — POST /api/garages/:id/credit-grants and
 * POST /api/garages/:id/credit-corrections.
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import type { WorkerApp } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateId, validateIdempotencyKey, validateNumber, validateString, sanitizePayload } from '../validation';
import { createRequestFingerprint } from '../idempotencyKeys';
import { CREDIT_AMOUNT_MAX_EGP, CREDIT_AMOUNT_MIN_EGP, CREDIT_CORRECTION_MAX_CREDITS } from '../domain/limits';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { withAdmin } from '../routes/combinators';
import { grantCreditsDoor, applyCorrectionDoor } from '../db/writePort/creditGrantWrites';

export function registerCreditWriteRoutes(app: WorkerApp): void {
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

      // Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
      // branch was deleted. D1 is the only backend.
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
    } catch (error: any) {
      if (error?.message === 'DELEGATE_NOT_FOUND' || error?.message === 'INVALID_DELEGATE_COMMISSION_BALANCE') {
        return c.json({ success: false, error: error.message }, 409);
      }
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  }, { error: 'ADMIN_ONLY' }));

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
      const amount = validateNumber(sanitized.amount, 'amount', { min: -CREDIT_CORRECTION_MAX_CREDITS, max: CREDIT_CORRECTION_MAX_CREDITS, integerOnly: true });
      if (amount === 0) return c.json({ success: false, error: 'INVALID_CREDIT_AMOUNT' }, 400);
      const callerUid = user.uid;
      const requestFingerprint = createRequestFingerprint({ garageId, amount, reason, kind: 'correction' });

      // Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
      // branch was deleted. D1 is the only backend.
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
    } catch (error: any) {
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  }, { error: 'ADMIN_ONLY' }));
}
