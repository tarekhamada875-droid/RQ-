/**
 * PIN verification & management routes — admin PIN check, PIN availability
 * probe, admin PIN change, admin session claim.
 *
 * Firebase erasure PR 2 batch 9 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import type { WorkerApp } from '../cloudflareWorker';
import { withAdmin } from '../routes/combinators';
import { claimWorkerSessionD1, clearAdminSettingsPinD1 } from '../db/writePort/sessionWrites';
import { checkPinAvailabilityAcrossAllD1, getAdminPinD1, saveEntityPinD1 } from '../db/writePort/pinRepo';
import { getSessionTokenSecret } from '../sessionTokens';
import {
  requireWorkerAuth,
  cleanPin,
  verifyPinMatch,
  isValidSessionId,
  validateNewPin,
  checkWorkerPinRateLimit,
  resetWorkerPinRateLimit,
} from '../sessionInfrastructure';
import { getSession } from '../db/repos/sessions';
import type { ErrorLike } from '../errors';

export function registerAdminPinRoutes(workerApp: WorkerApp): void {
  workerApp.post('/api/auth/verify-admin-pin', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const normalizedPin = cleanPin(body.pin);
      if (!normalizedPin) return c.json({ valid: false });
      const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
      const limit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
      if (limit.allowed === false) return c.json({ valid: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: limit.resetAt }, 429);
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ valid: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const check = verifyPinMatch(normalizedPin, await getAdminPinD1(d1));
      if (check.matches) await resetWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
      return c.json({ valid: check.matches });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error verifying admin PIN:', (error as ErrorLike | null | undefined)?.message || 'unknown');
      return c.json({ valid: false, error: 'SERVER_ERROR' }, 500);
    }
  });

  workerApp.post('/api/auth/check-pin-availability', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const normalizedPin = cleanPin(body.pin);
      if (!normalizedPin) return c.json({ taken: false });
      const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
      const limit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
      if (limit.allowed === false) return c.json({ taken: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: limit.resetAt }, 429);
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ taken: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const excludeId = typeof body.excludeId === 'string' ? body.excludeId : undefined;
      const result = await checkPinAvailabilityAcrossAllD1(d1, normalizedPin, excludeId);
      return c.json({ taken: Boolean(result.taken) });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error checking PIN availability:', (error as ErrorLike | null | undefined)?.message || 'unknown');
      return c.json({ taken: false, error: 'SERVER_ERROR' }, 500);
    }
  });

  workerApp.post('/api/admin/update-pin', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    return withAdmin(async () => {
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const normalizedNewPin = validateNewPin(body.newPin, 'newPin');
      const normalizedCurrentPin = cleanPin(body.currentPin);
      if (!normalizedCurrentPin) return c.json({ success: false, error: 'CURRENT_PIN_REQUIRED' }, 400);
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const storedPin = await getAdminPinD1(d1);
      if (!storedPin) return c.json({ success: false, error: 'ADMIN_PIN_NOT_CONFIGURED' }, 500);
      if (!verifyPinMatch(normalizedCurrentPin, storedPin).matches) return c.json({ success: false, error: 'CURRENT_PIN_INCORRECT' }, 400);
      const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
      const probeLimit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedNewPin);
      if (probeLimit.allowed === false) return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: probeLimit.resetAt }, 429);
      const pinCheck = await checkPinAvailabilityAcrossAllD1(d1, normalizedNewPin, 'auth_pin');
      if (pinCheck.taken) return c.json({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: pinCheck.name || '', role: pinCheck.role } }, 409);
      // B1 (2026-12-10): fingerprint the new PIN at set time so its next
      // login takes the fast path immediately.
      await saveEntityPinD1(d1, 'admin_settings', 'auth_pin', normalizedNewPin, getSessionTokenSecret(c.env));
      await clearAdminSettingsPinD1(d1);
      return c.json({ success: true });
    } catch (error: unknown) {
      console.error('[Worker Admin] Error updating PIN:', (error as ErrorLike | null | undefined)?.message || 'unknown');
      // PR M10: unified PIN-conflict contract — saveEntityPinD1 throws
      // 'PIN_PREVIOUSLY_USED' when the new admin PIN is in retired_pins.
      if ((error as ErrorLike | null | undefined)?.message === 'PIN_PREVIOUSLY_USED') {
        return c.json({ success: false, error: 'PIN_PREVIOUSLY_USED' }, 409);
      }
      return c.json({ success: false, error: (error as ErrorLike | null | undefined)?.message || 'SERVER_ERROR' }, 400);
    }
    })(c);
  });

  workerApp.post('/api/auth/claim-admin-session', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const effectiveUid = c.get('user')?.uid || '';
      const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!effectiveUid || !uid || !sessionId) return c.json({ success: false, error: 'INVALID_PARAMS' }, 400);
      if (!isValidSessionId(sessionId)) return c.json({ success: false, error: 'INVALID_SESSION_ID' }, 400);
      if (uid !== effectiveUid) return c.json({ success: false, error: 'UID_MISMATCH' }, 401);
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const ownDeviceRow = await getSession(d1, 'admin', effectiveUid, sessionId);
      const ownDeviceActive = ownDeviceRow?.isActive === true;
      const pinCheck = body.pin ? verifyPinMatch(cleanPin(body.pin), await getAdminPinD1(d1)) : { matches: false };
      if (!pinCheck.matches && !ownDeviceActive) return c.json({ success: false, error: 'INVALID_ADMIN_PIN' }, 403);
      const now = new Date();
      await claimWorkerSessionD1(d1, {
        uid: effectiveUid,
        role: 'admin',
        entityId: 'auth_pin',
        sessionId,
        isActive: true,
        lastActive: now.getTime(),
        createdAt: now.getTime()
      });
      return c.json({ success: true, sessionClaimed: true });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error claiming admin session:', (error as ErrorLike | null | undefined)?.message || 'unknown');
      return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
    }
  });
}
