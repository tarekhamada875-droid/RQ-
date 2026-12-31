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
import { normalizeDigits } from '../utils/plates';
import { apiFetch } from '../api/apiClient';
import { apiCall } from '../api/apiCall';
import { EntityRole } from '../types';
import type { Garage, Delegate } from '../types';
import { setRoleSessionToken } from './deviceSession';
import type { ErrorLike } from '../utils/errors';

export type { EntityRole };
export { SESSION_TIMEOUT_MS } from '../domain/auth/sessionPolicy';
export { getCanonicalSessionId } from './deviceSession';

async function validateOrRefreshSessionOnServer(uid: string, sessionId: string, role: string, entityId: string): Promise<boolean> {
  if (!uid || !sessionId || !role) return false;
  try {
    // The Bearer session token travels via apiClient's Authorization header;
    // no credential belongs in the body (Phase 1 PR 2, 2026-12-06).
    const data = await apiFetch<{ valid?: boolean }>('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      body: { uid, sessionId, role, entityId }
    });
    return !!data?.valid;
  } catch (e: unknown) {
    if ((e as ErrorLike | null | undefined)?.code === 'RATE_LIMIT_EXCEEDED' || (e as ErrorLike | null | undefined)?.status === 429) {
      console.warn('[AuthService] Session validation throttled by rate limiter:', (e as ErrorLike | null | undefined)?.message || e);
    } else {
      console.warn('[AuthService] Error validating session on server:', (e as ErrorLike | null | undefined)?.message || e);
    }
    throw e;
  }
}

async function releaseSessionOnServer(uid: string, sessionId: string, role: string, entityId: string): Promise<void> {
  if (!uid || !sessionId || !role) return;
  try {
    await apiFetch('/api/auth/release-session', {
      method: 'POST',
      body: { uid, sessionId, role, entityId }
    });
  } catch (e) {
    console.error('[AuthService] Error releasing session on server:', e);
    throw e;
  }
}

async function claimAdminSessionOnServer(uid: string, sessionId: string, pin?: string): Promise<{ success: boolean; error?: string }> {
  if (!uid || !sessionId) return { success: false, error: 'INVALID_PARAMS' };
  try {
    const data = await apiFetch('/api/auth/claim-admin-session', {
      method: 'POST',
      body: { uid, sessionId, pin }
    });
    return { success: !!data?.success, error: data?.error };
  } catch (e: unknown) {
    console.error('[AuthService] Error claiming admin session on server:', e);
    return { success: false, error: (e as ErrorLike).message };
  }
}

/**
 * Fallback TTL for non-garage client session tokens when the server does not
 * return an explicit `sessionTokenExpiresAt`. Garage credentials follow the
 * offline garage-session policy in deviceSession instead of this fallback.
 */
const SESSION_TOKEN_FALLBACK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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
  // invalid result must never fall through to browser writes, even if a
  // locally stored session would otherwise still look valid.
  let serverConfirmedInvalid = false;
  let validationErrorCode: string | undefined;
  try {
    if (await validateOrRefreshSessionOnServer(uid, sessionId, role, entityId)) {
      notifyWorkerSessionReady();
      return;
    }
    serverConfirmedInvalid = true;
  } catch (err) {
    validationErrorCode = (err as ErrorLike | null | undefined)?.code;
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
    } catch (err: unknown) {
      console.warn('Server admin session claim failed:', err);
    }
  }

  // The Worker is the only session authority. If it could not confirm the session
  // (offline or server error), fail closed; the browser never writes session records.
  const claimError = new Error(serverConfirmedInvalid ? 'SESSION_INVALID' : 'SESSION_SERVER_UNAVAILABLE') as Error & { code?: string };
  const causeCode = validationErrorCode;
  if (causeCode === 'NETWORK_ERROR' || causeCode === 'API_TIMEOUT') claimError.code = causeCode;
  throw claimError;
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
  }): Promise<{
    success: boolean;
    role?: 'admin' | 'delegate' | 'garage';
    accountId?: string;
    account?: Garage | Delegate;
    sessionClaimed?: boolean;
    sessionToken?: string;
    sessionTokenExpiresAt?: number;
    error?: string;
  }> => {
    try {
      // The Bearer device token travels via apiClient's Authorization header.
      const data = await apiFetch<{ success: boolean; role?: 'admin' | 'delegate' | 'garage'; accountId?: string; account?: Garage | Delegate; sessionClaimed?: boolean; sessionToken?: string; sessionTokenExpiresAt?: number; error?: string }>('/api/auth/verify-pin', {
        method: 'POST',
        body: { ...credentials }
      });
      if (typeof data.success === 'boolean') {
        if (data.success && data.sessionToken) {
          setRoleSessionToken(
            data.sessionToken,
            typeof data.sessionTokenExpiresAt === 'number'
              ? data.sessionTokenExpiresAt
              : Date.now() + SESSION_TOKEN_FALLBACK_TTL_MS
          );
        }
        return data;
      }
    } catch (e: unknown) {
      console.error('[AuthService] Error verifying PIN:', e);
      return { success: false, error: (e as ErrorLike).message || 'فشل التحقق من الخادم' };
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
