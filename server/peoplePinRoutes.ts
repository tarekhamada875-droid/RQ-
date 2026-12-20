/**
 * People PIN change route — POST /api/people/update-pin.
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */
import { requireWorkerAuth } from './sessionInfrastructure';
import { ValidationError, validateNewPin } from './validation';
import { checkPinAvailabilityAcrossAllD1, saveEntityPinD1 } from './db/writePort/pinRepo';
import { getSessionTokenSecret } from './sessionTokens';
import { checkWorkerPinRateLimit, resetWorkerPinRateLimit } from './workerPinRateLimiter';
import { canUpdateEntityPin } from './domain/authorization';
import type { WorkerApp } from './cloudflareWorker';
import type { ErrorLike } from './errors';

export function registerPeoplePinRoutes(app: WorkerApp): void {
  app.post('/api/people/update-pin', requireWorkerAuth, async (c) => {
    try {
      const user = c.get('user');
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const { entityType, entityId, newPin } = body;
      if (!entityType || !entityId || !['garages', 'delegates'].includes(entityType)) {
        return c.json({ success: false, error: 'INVALID_ENTITY_TYPE' }, 400);
      }

      const normNewPin = validateNewPin(newPin, 'newPin');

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
        } catch (limiterError: unknown) {
          console.error('[Worker People] PIN rate limiter failed for update-pin:', (limiterError as ErrorLike | null | undefined)?.message || limiterError);
          return c.json({ success: false, error: 'RATE_LIMITER_UNAVAILABLE' }, 503);
        }
      }
      if (pinProbeLimit && pinProbeLimit.allowed === false) {
        return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: pinProbeLimit.resetAt }, 429);
      }

      let targetGarageId: unknown = entityType === 'garages' ? entityId : undefined;
      if (!canUpdateEntityPin(user, entityType, targetGarageId)) {
        return c.json({ success: false, error: 'FORBIDDEN: Insufficient permissions' }, 403);
      }

      // Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
      // branch was deleted. D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const pinCheckD1 = await checkPinAvailabilityAcrossAllD1(d1, normNewPin, entityId);
      if (pinCheckD1.taken) {
        return c.json({
          success: false,
          error: 'PIN_ALREADY_TAKEN',
          takenBy: { name: user?.role === 'admin' ? (pinCheckD1.name || '') : '', role: pinCheckD1.role }
        }, 409);
      }
      // B1 (2026-12-10): fingerprint the new PIN at set time so its next
      // login takes the fast path immediately.
      await saveEntityPinD1(d1, entityType, entityId, normNewPin, getSessionTokenSecret(c.env));
      // The D1 entities carry no pin columns — only the updatedAt bump applies.
      await d1.prepare(`UPDATE ${entityType} SET updatedAt = ? WHERE id = ?`).bind(Date.now(), entityId).run();
      // Reset the PIN rate limiter on success — mirrors pinAuth.ts and adminPin.ts.
      // Without this, an admin renaming several PINs can throttle their own next login.
      if (limiterNamespace) {
        await resetWorkerPinRateLimit(limiterNamespace, user?.uid || '', c.req.header('cf-connecting-ip') || 'unknown', normNewPin).catch(() => undefined);
      }
      return c.json({ success: true });
    } catch (e: unknown) {
      console.error('[Worker People] Error in update-pin:', e);
      if (e instanceof ValidationError) {
        return c.json({ success: false, error: `INVALID_NEW_PIN: ${e.message}` }, e.statusCode as any);
      }
      // PR M10: unified PIN-conflict contract — both events return 409 with
      // the machine code, never a raw 500. saveEntityPinD1 throws
      // 'PIN_PREVIOUSLY_USED' when the PIN is in retired_pins (defense-in-
      // depth behind the pre-check above).
      if ((e as ErrorLike | null | undefined)?.message === 'PIN_PREVIOUSLY_USED') {
        return c.json({ success: false, error: 'PIN_PREVIOUSLY_USED' }, 409);
      }
      return c.json({ success: false, error: (e as ErrorLike | null | undefined)?.message || 'SERVER_ERROR' }, 500);
    }
  });
}
