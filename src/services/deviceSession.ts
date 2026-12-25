/**
 * Device session — the browser's Worker-issued credential (Phase 1 PR 2).
 *
 * Replaces Firebase anonymous sign-in: on boot the app calls
 * POST /api/auth/device-session, which mints an inert pre-login session
 * token (role 'worker' — reaches /api/auth/verify-pin only, resolves no
 * device doc). A successful PIN login upgrades the stored token in place
 * with the real role session token returned by verify-pin; the uid stays
 * the one this bootstrap minted, so the device-doc + session_index model
 * is untouched.
 *
 * Storage: localStorage `rq_device_session` = {uid, token, expiresAt}.
 * The canonical per-device sessionId keeps living in
 * `rq_canonical_session_id` (owned here now; authService re-exports it).
 *
 * This module must not import apiClient — apiClient reads the token from
 * here on every request, so the dependency points one way only. The
 * bootstrap POST uses raw fetch for the same reason.
 */
import { getApiUrl } from '../api/apiUrl';
import { debugRecorder } from '../debug/debugRecorder';
import { DEVICE_SESSION_STORAGE_KEY, CANONICAL_SESSION_ID_STORAGE_KEY, LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY } from '../utils/storageKeys';
import type { ErrorLike } from '../utils/errors';

export interface DeviceSessionUser {
  uid: string;
}

interface StoredDeviceSession {
  uid: string;
  token: string;
  expiresAt: number;
}

const EXPIRY_MARGIN_MS = 60_000;
const BOOTSTRAP_TIMEOUT_MS = 10_000;

let cachedSession: StoredDeviceSession | null = null;
let bootstrapPromise: Promise<DeviceSessionUser> | null = null;

function readStoredSession(): StoredDeviceSession | null {
  if (cachedSession) return cachedSession;
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(DEVICE_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed
      && typeof parsed.uid === 'string' && parsed.uid.length > 0
      && typeof parsed.token === 'string' && parsed.token.length > 0
      && typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
    ) {
      cachedSession = parsed;
      return cachedSession;
    }
  } catch {
    // Corrupted entry — treated as absent and overwritten by the next bootstrap.
  }
  return null;
}

function writeStoredSession(session: StoredDeviceSession): void {
  cachedSession = session;
  try {
    localStorage.setItem(DEVICE_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Storage may be disabled/quota-limited; the in-memory copy still covers
    // this page load, and the next boot re-bootstraps.
  }
}

function usableStoredSession(): StoredDeviceSession | null {
  const session = readStoredSession();
  if (session && session.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return session;
  return null;
}

export function getDeviceSessionUser(): DeviceSessionUser | null {
  const session = usableStoredSession();
  return session ? { uid: session.uid } : null;
}

export function getStoredSessionToken(): string {
  const session = usableStoredSession();
  return session ? session.token : '';
}

/**
 * Canonical per-device session id (moved from authService — one owner).
 * Same key, same fallback format, so existing devices keep their id.
 */
export const getCanonicalSessionId = (): string => {
  if (typeof window === 'undefined') return 'server_session';
  try {
    let sid = localStorage.getItem(CANONICAL_SESSION_ID_STORAGE_KEY);
    if (!sid) {
      // Also check rq_garage_device_id for backward compatibility
      sid = localStorage.getItem(LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY);
      if (!sid) {
        sid = typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : 'sess_' + Math.random().toString(36).substring(2) + Date.now().toString(36);
      }
      localStorage.setItem(CANONICAL_SESSION_ID_STORAGE_KEY, sid);
    }
    return sid;
  } catch {
    return 'fallback_session_' + Date.now();
  }
};

export async function ensureDeviceSession(): Promise<DeviceSessionUser> {
  const session = usableStoredSession();
  if (session) return { uid: session.uid };
  if (!bootstrapPromise) {
    debugRecorder.authEvent('device_session_begin');
    const startMs = Date.now();
    bootstrapPromise = bootstrap(startMs).finally(() => {
      bootstrapPromise = null;
    });
  }
  return bootstrapPromise;
}

async function bootstrap(startMs: number): Promise<DeviceSessionUser> {
  try {
    const response = await fetch(getApiUrl('/api/auth/device-session'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: getCanonicalSessionId() }),
      signal: AbortSignal.timeout(BOOTSTRAP_TIMEOUT_MS),
    });
    const data = await response.json().catch(() => null) as { success?: boolean; uid?: string; token?: string; error?: string; expiresAt?: number } | null;
    if (!response.ok || !data?.success || typeof data?.uid !== 'string' || typeof data?.token !== 'string') {
      throw new Error(data?.error || `DEVICE_SESSION_HTTP_${response.status}`);
    }
    writeStoredSession({
      uid: data.uid,
      token: data.token,
      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    debugRecorder.authEvent('device_session_success', {
      uid: data.uid,
      ms: Date.now() - startMs,
    });
    return { uid: data.uid };
  } catch (err: unknown) {
    debugRecorder.authEvent('device_session_error', {
      ms: Date.now() - startMs,
      code: (err as ErrorLike | null | undefined)?.name === 'TimeoutError' ? 'DEVICE_SESSION_TIMEOUT' : null,
      msg: String((err as ErrorLike | null | undefined)?.message || '').slice(0, 200),
    });
    throw err;
  }
}

/**
 * Upgrade the stored credential after a successful PIN login: verify-pin
 * returns a role session token for the SAME uid this device bootstrapped,
 * so the token is swapped in place and the uid is never duplicated.
 */
export function setRoleSessionToken(token: string, expiresAt: number): void {
  const session = readStoredSession();
  if (!session || !token) return;
  writeStoredSession({ ...session, token, expiresAt });
}

/** Drop the stored credential entirely — the next ensure re-bootstraps. */
export function clearDeviceSession(): void {
  cachedSession = null;
  try {
    localStorage.removeItem(DEVICE_SESSION_STORAGE_KEY);
  } catch {
    // Storage-restricted environments: the in-memory purge still applies.
  }
}
