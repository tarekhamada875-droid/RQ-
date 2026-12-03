/**
 * authService — the single client-side auth/session service.
 *
 * Owns every client-facing session concern:
 *   - canonical session id (localStorage-backed device session id)
 *   - login credential verification (POST /api/auth/verify-pin)
 *   - session lifecycle: claim / refresh / release, all server-authoritative
 *     (the browser never writes session records — deny-all rules, #934)
 *   - admin session PIN claim and logout PIN re-verification
 *   - PIN availability probes for admin create/edit flows
 *   - admin active-session list/revoke (POST /api/auth/sessions*)
 *
 * Absorbed sessionService (admin active sessions) and authSessionService
 * (claim/release/refresh orchestration) — one module instead of three.
 * The claim cache and release/claim serialization maps were dropped: claim
 * is validate-first against the Worker, so a stale or uncertain release is
 * caught by the server's own answer, not by client-side bookkeeping.
 */
import { auth } from '../firebase';
import { normalizeDigits } from '../utils/plates';
import { apiFetch } from '../api/apiClient';
import { apiCall } from '../api/apiCall';
import { debugRecorder } from '../debug/debugRecorder';
import { EntityRole } from '../types';

export type { EntityRole };
export { SESSION_TIMEOUT_MS } from '../domain/auth/sessionPolicy';

/**
 * AUDIT EXTENSION (2026-11-19, owner login-hang investigation):
 * Wrap auth.currentUser.getIdToken() with debug-recorder visibility. The
 * previous call sites used `await auth.currentUser.getIdToken().catch(() => '')`
 * — silent, no timing, no event when it hung. A hung token refresh was the
 * prime suspect in the owner's login-hang incident (rq-debug-2026-11-19
 * file showed 0 API calls past boot, no JS errors, no listener registration
 * past system_config_worker_api — pointing at this exact call as the stall).
 *
 * Behavior is identical: on error or no-current-user, returns ''.
 *
 * The `label` argument flows into the debug event so a single debug file
 * shows which call site a hung token refresh originated from.
 */
async function getAuthIdTokenForDebug(label: string): Promise<string> {
  const hasUser = typeof auth.currentUser?.getIdToken === 'function';
  if (!hasUser) {
    debugRecorder.authEvent('get_id_token_skipped', { label, reason: 'no_current_user' });
    return '';
  }
  const startMs = Date.now();
  try {
    const token = await auth.currentUser!.getIdToken();
    debugRecorder.authEvent('get_id_token_success', { label, ms: Date.now() - startMs });
    return token;
  } catch (err: any) {
    debugRecorder.authEvent('get_id_token_error', {
      label,
      ms: Date.now() - startMs,
      code: err?.code || null,
      msg: String(err?.message || '').slice(0, 200),
    });
    return '';
  }
}

async function validateOrRefreshSessionOnServer(uid: string, sessionId: string, role: string, entityId: string): Promise<boolean> {
  if (!uid || !sessionId || !role) return false;
  try {
    const firebaseIdToken = await getAuthIdTokenForDebug('validateOrRefreshSessionOnServer');
    const data = await apiFetch<{ valid?: boolean }>('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      body: { uid, sessionId, role, entityId, firebaseIdToken }
    });
    return !!data?.valid;
  } catch (e: any) {
    if (e?.code === 'RATE_LIMIT_EXCEEDED' || e?.status === 429) {
      console.warn('[AuthService] Session validation throttled by rate limiter:', e?.message || e);
    } else {
      console.warn('[AuthService] Error validating session on server:', e?.message || e);
    }
    throw e;
  }
}

async function releaseSessionOnServer(uid: string, sessionId: string, role: string, entityId: string): Promise<void> {
  if (!uid || !sessionId || !role) return;
  try {
    const firebaseIdToken = await getAuthIdTokenForDebug('releaseSessionOnServer');
    await apiFetch('/api/auth/release-session', {
      method: 'POST',
      body: { uid, sessionId, role, entityId, firebaseIdToken }
    });
  } catch (e) {
    console.error('[AuthService] Error releasing session on server:', e);
    throw e;
  }
}

async function claimAdminSessionOnServer(uid: string, sessionId: string, pin?: string): Promise<{ success: boolean; error?: string }> {
  if (!uid || !sessionId) return { success: false, error: 'INVALID_PARAMS' };
  try {
    const firebaseIdToken = await getAuthIdTokenForDebug('claimAdminSessionOnServer');
    const data = await apiFetch('/api/auth/claim-admin-session', {
      method: 'POST',
      body: { uid, sessionId, pin, firebaseIdToken }
    });
    return { success: !!data?.success, error: data?.error };
  } catch (e: any) {
    console.error('[AuthService] Error claiming admin session on server:', e);
    return { success: false, error: e.message };
  }
}

export const getCanonicalSessionId = (): string => {
  if (typeof window === 'undefined') return 'server_session';
  try {
    let sid = localStorage.getItem('rq_canonical_session_id');
    if (!sid) {
      // Also check rq_garage_device_id for backward compatibility
      sid = localStorage.getItem('rq_garage_device_id');
      if (!sid) {
        sid = typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : 'sess_' + Math.random().toString(36).substring(2) + Date.now().toString(36);
      }
      localStorage.setItem('rq_canonical_session_id', sid);
    }
    return sid;
  } catch {
    return 'fallback_session_' + Date.now();
  }
};

const notifyWorkerSessionReady = (): void => {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('rq-session-ready'));
};

interface ClaimSessionParams {
  role: EntityRole;
  entityId: string;
  sessionId: string;
  uid: string;
  pin?: string;
}

export const claimEntitySession = async ({ role, entityId, sessionId, uid, pin }: ClaimSessionParams): Promise<void> => {
  if (!role || !entityId || !sessionId || !uid) {
    throw new Error('INVALID_SESSION_PARAMS');
  }

  // 1. Authoritative server validation. A session claimed server-side by
  // verify-pin moments ago validates here without a second write. A confirmed
  // invalid result must never fall through to browser writes: a matching
  // legacy session document can still permit heartbeat-only Firestore
  // updates even though the Worker has explicitly rejected the session.
  let serverConfirmedInvalid = false;
  try {
    if (await validateOrRefreshSessionOnServer(uid, sessionId, role, entityId)) {
      notifyWorkerSessionReady();
      return;
    }
    serverConfirmedInvalid = true;
  } catch (err) {
    // A transport/server error is not proof of revocation, but the session is
    // unconfirmed — fail closed below rather than claiming locally.
    console.warn('Server session validation unavailable; failing closed:', err);
  }

  // 2. For Admin role: authoritative server claim with the PIN or existing token.
  if (role === 'admin') {
    try {
      const serverClaim = await claimAdminSessionOnServer(uid, sessionId, pin);
      if (serverClaim.success) {
        notifyWorkerSessionReady();
        return;
      }
    } catch (err: any) {
      console.warn('Server admin session claim failed:', err);
    }
  }

  // The Worker is the only session authority. If it could not confirm the session
  // (offline or server error), fail closed; the browser never writes session records.
  throw new Error(serverConfirmedInvalid ? 'SESSION_INVALID' : 'SESSION_SERVER_UNAVAILABLE');
};

export const releaseEntitySession = async ({ role, entityId, sessionId, uid }: ClaimSessionParams): Promise<void> => {
  if (!role || !entityId || !sessionId || !uid) return;
  // The server owns the security documents. Never write session docs here.
  await releaseSessionOnServer(uid, sessionId, role, entityId);
};

export const refreshEntitySession = async ({ role, entityId, sessionId, uid }: ClaimSessionParams): Promise<boolean | null> => {
  if (!role || !entityId || !sessionId || !uid) return null;
  try {
    // Session freshness and entity heartbeat are server-authoritative. The
    // browser may request a refresh, but it must not write security or entity
    // session fields directly because that creates a second authority beside
    // /api/auth/validate-or-refresh-session.
    const valid = await validateOrRefreshSessionOnServer(uid, sessionId, role, entityId);
    if (!valid) {
      console.warn('[AuthService] Server rejected session refresh', { role, entityId });
      return false;
    }
    return true;
  } catch (err) {
    // A transport/server failure is not proof of revocation. Let the caller
    // preserve the current session while retrying on the next heartbeat.
    console.warn('refreshEntitySession failed:', err);
    return null;
  }
};

export interface ActiveSession {
  id: string;
  isCurrent: boolean;
  isActive: boolean;
  createdAt: string | null;
  lastActive: string | null;
}

interface SessionRevokeResponse {
  revokedSession: string;
  wasCurrent: boolean;
}

export async function listActiveSessions(): Promise<ActiveSession[]> {
  const res = await apiCall<{ sessions: ActiveSession[] }>('/api/auth/sessions');
  return Array.isArray(res?.sessions) ? res.sessions : [];
}

export async function revokeActiveSession(sessionKey: string): Promise<SessionRevokeResponse> {
  if (!/^[a-f0-9]{64}$/.test(sessionKey)) {
    throw new Error('INVALID_SESSION_KEY');
  }
  return apiCall<SessionRevokeResponse>(`/api/auth/sessions/${sessionKey}`, { method: 'DELETE' });
}

export const authService = {
  checkPinAvailability: async (normalizedPinVal: string, excludeId?: string): Promise<{ taken: boolean; role?: string; roleKey?: 'admin' | 'delegate' | 'garage' | 'retired'; name?: string }> => {
    const data = await apiFetch<{ taken: boolean; role?: string; name?: string }>('/api/auth/check-pin-availability', {
      method: 'POST',
      body: { pin: normalizedPinVal, excludeId }
    });
    if (typeof data.taken !== 'boolean') throw new Error('PIN_AVAILABILITY_CHECK_FAILED');
    return data;
  },

  isPinTaken: async (pin: string, excludeId?: string): Promise<{ taken: boolean; role?: string; roleKey?: 'admin' | 'delegate' | 'garage' | 'retired'; name?: string }> => {
    return authService.checkPinAvailability(pin, excludeId);
  },

  authenticateUserCredentials: async (credentials: {
    input?: string;
    pin?: string;
    expectedRole?: 'delegate';
    uid?: string;
    sessionId?: string;
    firebaseIdToken?: string;
  }): Promise<{
    success: boolean;
    role?: 'admin' | 'delegate' | 'garage';
    accountId?: string;
    account?: any;
    sessionClaimed?: boolean;
    error?: string;
  }> => {
    try {
      let token = credentials.firebaseIdToken;
      if (!token && auth && auth.currentUser) {
        try {
          token = await getAuthIdTokenForDebug('authenticateUserCredentials');
        } catch (tErr) {
          console.warn('[AuthService] Could not obtain ID token:', tErr);
        }
      }

      const payload = {
        ...credentials,
        ...(token ? { firebaseIdToken: token } : {})
      };

      const data = await apiFetch<{ success: boolean; role?: 'admin' | 'delegate' | 'garage'; accountId?: string; account?: any; sessionClaimed?: boolean; error?: string }>('/api/auth/verify-pin', {
        method: 'POST',
        body: payload
      });
      if (typeof data.success === 'boolean') {
        return data;
      }
    } catch (e: any) {
      console.error('[AuthService] Error verifying PIN:', e);
      return { success: false, error: e.message || 'فشل التحقق من الخادم' };
    }

    return { success: false, error: 'تعذر الاتصال بخادم التحقق' };
  },

  verifyAdminPinForLogout: async (inputPin: string): Promise<boolean> => {
    const normInput = normalizeDigits(String(inputPin || '')).replace(/\D/g, '');
    try {
      const data = await apiFetch('/api/auth/verify-admin-pin', {
        method: 'POST',
        body: { pin: normInput }
      });
      if (typeof data.valid === 'boolean') {
        return data.valid;
      }
    } catch (e) {
      console.error('[AuthService] Error verifying admin PIN for logout:', e);
    }

    return false;
  },
};
