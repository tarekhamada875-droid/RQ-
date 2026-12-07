/**
 * People PIN change route — POST /api/people/update-pin.
 *
 * Rate-limited availability probe, admin-only name disclosure on collisions,
 * and the C2 rule that a PIN change never sweeps live device sessions.
 * Split from creditGrantRoutes.ts (F1, pure move).
 */
import { adminDb } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { ValidationError, validateNewPin } from '../validation';
import { checkPinAvailabilityAcrossAll, saveEntityPin } from '../pinRepository';
import { checkPinAvailabilityAcrossAllD1, saveEntityPinD1 } from '../db/writePort/pinRepo';
import { resolveDataBackend } from '../dataBackend';
import { checkWorkerPinRateLimit } from '../workerPinRateLimiter';
import { canUpdateEntityPin } from '../domain/authorization';
import type { WorkerApp } from '../cloudflareWorker';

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

      const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      if (d1) {
        const pinCheckD1 = await checkPinAvailabilityAcrossAllD1(d1, normNewPin, entityId);
        if (pinCheckD1.taken) {
          return c.json({
            success: false,
            error: 'PIN_ALREADY_TAKEN',
            takenBy: { name: user?.role === 'admin' ? (pinCheckD1.name || '') : '', role: pinCheckD1.role }
          }, 400);
        }
        await saveEntityPinD1(d1, entityType, entityId, normNewPin);
        // The fs path also clears the legacy pin fields on the entity doc
        // (C2 rule: no session sweep). The D1 entities carry no pin columns —
        // only the updatedAt bump applies.
        await d1.prepare(`UPDATE ${entityType} SET updatedAt = ? WHERE id = ?`).bind(Date.now(), entityId).run();
        return c.json({ success: true });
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

      // C2 (owner decision 2026-11-29: one PIN may be live on several devices):
      // a PIN change no longer sweeps session_index to deactivate every live
      // device doc under the old PIN. New logins need the NEW PIN; existing
      // sessions are bounded by the 24h idle expiry and revocable per device
      // (DELETE /api/auth/sessions/:key) or fleet-wide (invalidate-all-sessions).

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
}
