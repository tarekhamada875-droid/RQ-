/**
 * Device session bootstrap — POST /api/auth/device-session.
 *
 * Migration plan Phase 1 / PR 2 (2026-12-06): the browser no longer uses
 * Firebase anonymous sign-in to obtain a pre-login identity. Instead it calls
 * this endpoint once per device-session, which mints an inert 'worker'-role
 * session token: it authenticates only /api/auth/verify-pin (skipRoleResolution)
 * and resolves no device doc, so it grants nothing by itself — the same
 * role the old anonymous Firebase token effectively played.
 *
 * No database writes: there is no device doc and no session_index entry for
 * this credential. A real device doc is created by verify-pin on successful
 * PIN login, exactly as before. Unauthenticated by design — the only thing it
 * dispenses is a token that cannot reach data, and verify-pin has its own
 * per-IP/per-PIN rate limiter.
 */
import type { WorkerApp } from '../cloudflareWorker';
import { SESSION_TOKEN_TTL_MS, getSessionTokenSecret, mintSessionToken } from '../sessionTokens';
import { isValidSessionId } from '../validation';

function randomUid(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `w_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function registerDeviceBootstrapRoutes(workerApp: WorkerApp): void {
  workerApp.post('/api/auth/device-session', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId) return c.json({ success: false, error: 'SESSION_ID_REQUIRED' }, 400);
      if (!isValidSessionId(sessionId)) return c.json({ success: false, error: 'INVALID_SESSION_ID' }, 400);

      const secret = getSessionTokenSecret(c.env);
      if (!secret) {
        console.error('[Worker Auth] device-session bootstrap unavailable: SESSION_TOKEN_SECRET is not configured');
        return c.json({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' }, 503);
      }

      const uid = randomUid();
      const token = await mintSessionToken({ uid, role: 'worker', garageId: null, deviceId: sessionId }, secret);
      if (!token) return c.json({ success: false, error: 'TOKEN_MINT_FAILED' }, 500);

      return c.json({ success: true, uid, sessionId, token, expiresAt: Date.now() + SESSION_TOKEN_TTL_MS });
    } catch (error: unknown) {
      console.error('[Worker Auth] Unexpected error in device-session bootstrap:', error);
      return c.json({ success: false, error: 'DEVICE_SESSION_FAILED' }, 500);
    }
  });
}
