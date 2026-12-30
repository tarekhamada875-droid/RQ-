/**
 * People PIN change route — POST /api/people/update-pin.
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */
import { requireWorkerAuth } from './sessionInfrastructure';
import { ValidationError, validateNewPin } from './validation';
import { checkPinAvailabilityAcrossAllD1, planEntityPinSaveD1 } from './db/writePort/pinRepo';
import { andGuards, firstRow, type D1Guard } from './db/repos/rows';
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
      const notFoundError = entityType === 'garages' ? 'GARAGE_NOT_FOUND' : 'DELEGATE_NOT_FOUND';

      let pinProbeLimit: { allowed: true } | { allowed: false; resetAt?: number; bucket?: string } | null = null;
      const limiterNamespace = c.env?.PIN_RATE_LIMITER;
      const isProduction = String(c.env?.ENVIRONMENT || '').trim() === 'production';
      if (!limiterNamespace) {
        if (isProduction) return c.json({ success: false, error: 'RATE_LIMITER_UNAVAILABLE' }, 503);
        console.warn('[Worker People] PIN_RATE_LIMITER binding missing — update-pin probe is running WITHOUT rate limiting (development/test only)');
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
      const entity = await firstRow(d1, `SELECT * FROM ${entityType} WHERE id = ?`, entityId);
      if (!entity) return c.json({ success: false, error: notFoundError }, 404);
      const now = Date.now();
      const versionGuard: D1Guard = {
        sql: `EXISTS (SELECT 1 FROM ${entityType} WHERE id = ? AND updatedAt IS ?)`,
        params: [entityId, entity.updatedAt ?? null],
      };
      const pinPlan = await planEntityPinSaveD1(d1, entityType, entityId, normNewPin, getSessionTokenSecret(c.env), {
        now,
        guard: versionGuard,
        afterGuard: { sql: 'changes() = 1', params: [] },
      });
      const updateGuard = andGuards(versionGuard, pinPlan.ownershipGuard);
      const update = d1.prepare(
        `UPDATE ${entityType} SET updatedAt = ? WHERE id = ? AND ${updateGuard?.sql ?? '1 = 0'}`
      ).bind(now, entityId, ...(updateGuard?.params ?? []));
      const results = await d1.batch([
        ...pinPlan.before,
        update,
        ...pinPlan.after,
      ]);
      if (Number(results[pinPlan.before.length]?.meta.changes ?? 0) !== 1) {
        const latest = await firstRow(d1, `SELECT id FROM ${entityType} WHERE id = ?`, entityId);
        if (!latest) return c.json({ success: false, error: notFoundError }, 404);
        return c.json({ success: false, error: 'ENTITY_UPDATE_CONFLICT' }, 409);
      }
      // Reset the PIN rate limiter on success — mirrors pinAuth.ts and adminPin.ts.
      // Without this, an admin renaming several PINs can throttle their own next login.
      if (limiterNamespace) {
        await resetWorkerPinRateLimit(limiterNamespace, user?.uid || '', c.req.header('cf-connecting-ip') || 'unknown', normNewPin).catch(() => undefined);
      }
      return c.json({ success: true });
    } catch (e: unknown) {
      console.error('[Worker People] Error in update-pin:', e);
      if (e instanceof ValidationError) {
        return c.json({ success: false, error: `INVALID_NEW_PIN: ${e.message}` }, e.statusCode);
      }
      // PR M10: unified PIN-conflict contract — both events return 409 with
      // the machine code, never a raw 500. planEntityPinSaveD1 throws these
      // errors when a concurrent write changes PIN ownership or retirement.
      if ((e as ErrorLike | null | undefined)?.message === 'PIN_ALREADY_TAKEN') {
        return c.json({ success: false, error: 'PIN_ALREADY_TAKEN' }, 409);
      }
      if ((e as ErrorLike | null | undefined)?.message === 'PIN_PREVIOUSLY_USED') {
        return c.json({ success: false, error: 'PIN_PREVIOUSLY_USED' }, 409);
      }
      return c.json({ success: false, error: (e as ErrorLike | null | undefined)?.message || 'SERVER_ERROR' }, 500);
    }
  });
}
