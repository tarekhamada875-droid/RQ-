/**
 * PIN verification & management routes — admin PIN check, PIN availability
 * probe, admin PIN change, admin session claim. Split from
 * workerSessionRoutes.ts (F1, pure moves).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { withAdmin } from '../routes/combinators';
import { adminDb } from '../firebaseAdmin';
import {
  requireWorkerAuth,
  writeSessionIndex,
  cleanPin,
  verifyPinMatch,
  getAdminPin,
  checkPinAvailabilityAcrossAll,
  saveEntityPin,
  isValidSessionId,
  validateNewPin,
  checkWorkerPinRateLimit,
  resetWorkerPinRateLimit,
} from '../sessionInfrastructure';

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
      const check = verifyPinMatch(normalizedPin, await getAdminPin());
      if (check.matches) await resetWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
      return c.json({ valid: check.matches });
    } catch (error: any) {
      console.error('[Worker Auth] Error verifying admin PIN:', error?.message || 'unknown');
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
      // Audit N2: pass normalizedPin so the per-target-PIN bucket is checked.
      const limit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
      if (limit.allowed === false) return c.json({ taken: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: limit.resetAt }, 429);
      const result = await checkPinAvailabilityAcrossAll(normalizedPin, typeof body.excludeId === 'string' ? body.excludeId : undefined);
      return c.json({ taken: Boolean(result.taken) });
    } catch (error: any) {
      console.error('[Worker Auth] Error checking PIN availability:', error?.message || 'unknown');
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
      const storedPin = await getAdminPin();
      if (!storedPin) return c.json({ success: false, error: 'ADMIN_PIN_NOT_CONFIGURED' }, 500);
      if (!verifyPinMatch(normalizedCurrentPin, storedPin).matches) return c.json({ success: false, error: 'CURRENT_PIN_INCORRECT' }, 400);
      // Audit fix (2026-11-21): rate-limit the availability probe — the route
      // answers "is this PIN taken anywhere" for arbitrary candidate PINs.
      const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
      const probeLimit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedNewPin);
      if (probeLimit.allowed === false) return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: probeLimit.resetAt }, 429);
      const pinCheck = await checkPinAvailabilityAcrossAll(normalizedNewPin, 'auth_pin');
      if (pinCheck.taken) return c.json({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: pinCheck.name || '', role: pinCheck.role } }, 400);
      await saveEntityPin('admin_settings', 'auth_pin', normalizedNewPin);
      await adminDb.doc('admin_settings/auth_pin').set({ pin: null, pinLookupHash: null, updatedAt: new Date() }, { merge: true });

      // C2 (owner decision 2026-11-29): a PIN change no longer kicks live
      // devices — anywhere. New logins need the NEW PIN; existing sessions are
      // bounded by the 24h idle expiry and revocable per device
      // (DELETE /api/auth/sessions/:key) or fleet-wide (invalidate-all-sessions).

      return c.json({ success: true });
    } catch (error: any) {
      console.error('[Worker Admin] Error updating PIN:', error?.message || 'unknown');
      return c.json({ success: false, error: error?.message || 'SERVER_ERROR' }, 400);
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
      // PIN-less re-claim is allowed only for THIS device's own still-active
      // session doc (device-doc authority). The retired root doc must never
      // authorize a claim: a kicked device's root doc stayed isActive:true
      // (kicks deactivate the device doc only), so a root-based check let a
      // kicked admin device silently resurrect its session by navigating.
      const ownDevice = await adminDb.doc(`admin_sessions/${effectiveUid}/sessions/${sessionId}`).get();
      const ownDeviceData = ownDevice.exists ? ownDevice.data() || {} : {};
      const pinCheck = body.pin ? verifyPinMatch(cleanPin(body.pin), await getAdminPin()) : { matches: false };
      if (!pinCheck.matches && !(ownDeviceData.isActive === true && ownDeviceData.sessionId === sessionId)) return c.json({ success: false, error: 'INVALID_ADMIN_PIN' }, 403);
      // C2 (owner decision 2026-11-29: one PIN may be live on several devices):
      // re-claiming the admin session creates/refreshes THIS device's session
      // only — no entity markers, no eviction of any other device. Root session
      // docs are retired (#937).
      const now = new Date();
      const sessionData = { uid: effectiveUid, role: 'admin', entityId: 'auth_pin', sessionId, isActive: true, lastActive: now, createdAt: now };
      await Promise.all([
        adminDb.doc(`admin_sessions/${effectiveUid}/sessions/${sessionId}`).set(sessionData, { merge: true }),
        Promise.resolve(writeSessionIndex(null, sessionData)),
      ]);
      return c.json({ success: true, sessionClaimed: true });
    } catch (error: any) {
      console.error('[Worker Auth] Error claiming admin session:', error?.message || 'unknown');
      return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
    }
  });
}
