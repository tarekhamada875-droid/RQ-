/**
 * Session infrastructure — auth middleware, session resolution helpers,
 * and worker session definitions.
 *
 * Firebase erasure PR 2 batch 11 (2026-12-08): the Firestore fallback paths
 * were deleted. D1 is the only backend.
 *   - Role resolution (worker → admin/garage) now queries D1's admins/garages
 *     tables instead of Firestore docs.
 *   - resolveWorkerSessionUser is now D1-only (the Firestore session-index
 *     walk and legacy device-doc fallback were deleted).
 *   - writeSessionIndex / updateSessionIndex were deleted (dead code — session
 *     routes use D1's claimWorkerSessionD1 / revokeWorkerSessionD1 / touchWorker-
 *     SessionD1).
 *   - sessionIndexPath was deleted (only used by the deleted index helpers).
 *   - The legacy Firestore pin-repo imports were removed (dead code — route
 *     handlers use the D1 pin repo in server/db/writePort/pinRepo.ts directly).
 */
import type { WorkerUser } from './cloudflareWorker';
import { getSessionTokenSecret, looksLikeSessionToken, verifySessionToken, type SessionTokenClaims } from './sessionTokens';
import { isValidBackendOperatorToken } from './backendOperatorToken';
import { cleanPin, verifyPinMatch } from './pinCrypto';
import { isNewPinFormat, validateNewPin, isValidSessionId } from './validation';
import { hashSessionId, toSessionSummary } from './auth/sessionMarkers';
import { canInvalidateAllSessions } from './domain/authorization';
import { checkWorkerPinRateLimit, resetWorkerPinRateLimit } from './workerPinRateLimiter';
import { getCachedRole, setCachedRole, getCachedSession, setCachedSession } from './authCache';
import { resolveWorkerSessionUserD1, WORKER_SESSION_DEFINITIONS } from './db/writePort/sessionWrites';
import type { D1Db } from './db/repos/rows';
import type { ErrorLike } from './errors';
import type { WorkerContext } from './cloudflareWorker';

export interface WorkerAuthMiddleware {
  (c: WorkerContext, next: () => Promise<void>, options?: { skipRoleResolution?: boolean }): Promise<Response | void>;
}

/**
 * The one idle window every Worker session lives inside (owner decision,
 * multi-device model 2026-11-29): a session is valid only while
 * now − lastActive is within this bound.
 */
export const SESSION_IDLE_EXPIRY_MS = 24 * 60 * 60 * 1000;

function workerSessionDefinition(role: string | undefined) {
  return role ? WORKER_SESSION_DEFINITIONS[role] : undefined;
}

/**
 * D1-only session resolution. Delegates to resolveWorkerSessionUserD1 which
 * reads the sessions + session_index tables. Returns SESSION_REVOKED if D1
 * is not bound (the project is committed to D1).
 */
async function resolveWorkerSessionUser(
  uid: string,
  sessionId: string,
  expectedRole: string | undefined,
  d1: D1Db | null
): Promise<{ user: WorkerUser; error?: never } | { user?: never; error: 'SESSION_REVOKED' | 'SESSION_EXPIRED' }> {
  if (!uid || !sessionId) return { error: 'SESSION_REVOKED' };
  if (!d1) return { error: 'SESSION_REVOKED' };
  return resolveWorkerSessionUserD1(d1, uid, sessionId, expectedRole, SESSION_IDLE_EXPIRY_MS);
}

// Helper: Worker Authentication Middleware
export const requireWorkerAuth: WorkerAuthMiddleware = async function requireWorkerAuth(
  c: WorkerContext,
  next: () => Promise<void>,
  options: { skipRoleResolution?: boolean } = {}
) {
  // Check diagnostic / operator token first
  const operatorToken = c.req.header('x-backend-operator-token');
  const configuredToken = c.env?.BACKEND_OPERATOR_TOKEN || process.env.BACKEND_OPERATOR_TOKEN;
  if (operatorToken && isValidBackendOperatorToken(operatorToken, configuredToken)) {
    const method = c.req.method.toUpperCase();
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
      return c.json({
        success: false,
        error: 'FORBIDDEN: Mutating operations via backend operator token are prohibited. Use authentic role-specific credentials instead.'
      }, 403);
    }

    c.set('user', {
      uid: 'backend-operator',
      role: 'viewer',
      entityId: 'backend-operator',
      displayName: 'Backend Operator'
    });
    return next();
  }

  const authHeader = c.req.header('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return c.json({ success: false, error: 'UNAUTHORIZED: Bearer token required' }, 401);
  }

  const tokenSecret = getSessionTokenSecret(c.env);
  if (!tokenSecret) {
    console.error('[Worker Auth] SESSION_TOKEN_SECRET is not configured — refusing all authenticated requests');
    return c.json({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' }, 503);
  }
  if (!looksLikeSessionToken(token)) {
    return c.json({ success: false, error: 'INVALID_TOKEN', message: 'Legacy Firebase credentials are no longer accepted' }, 401);
  }
  const sessionClaims: SessionTokenClaims | null = await verifySessionToken(token, tokenSecret);
  if (!sessionClaims) {
    return c.json({ success: false, error: 'INVALID_TOKEN', message: 'Session token verification failed' }, 401);
  }

  try {
    const decoded = sessionClaims;
    const claims = decoded as SessionTokenClaims & { user_id?: string; sub?: string; entityId?: string };
    const decodedUid = claims.uid || claims.user_id || claims.sub || '';
    let role: string = claims.role || 'worker';
    let garageId = claims.garageId || null;
    const entityId = claims.entityId || decodedUid;
    const iat = typeof claims.iat === 'number' ? claims.iat : 0;

    // Firebase erasure PR 2 batch 11 (2026-12-08): role resolution now uses
    // D1 instead of Firestore. Only runs for 'worker' role tokens (pre-login
    // bootstrap) — after PIN login the token carries the real role.
    if (!options.skipRoleResolution && (!role || role === 'worker')) {
      const cached = getCachedRole({ uid: decodedUid, iat });
      if (cached) {
        role = cached.role;
        garageId = cached.garageId;
      } else {
        const d1 = c.env?.DB;
        if (d1) {
          const adminRow = await d1.prepare('SELECT id FROM admins WHERE id = ?').bind(decodedUid).first();
          if (adminRow) {
            role = 'admin';
          } else {
            const garageRow = await d1.prepare('SELECT id FROM garages WHERE id = ?').bind(decodedUid).first();
            if (garageRow) {
              role = 'garage';
              garageId = decodedUid;
            }
          }
          setCachedRole({ uid: decodedUid, iat }, { role, garageId, entityId });
        }
      }
    }

    const sessionId = sessionClaims?.deviceId || (c.req.header('x-session-id') || '').trim();
    const requiresActiveSession = Boolean(workerSessionDefinition(role));
    if (!options.skipRoleResolution && (requiresActiveSession || role === 'worker') && !sessionId) {
      return c.json({ success: false, error: 'SESSION_REVOKED' }, 401);
    }
    if (!options.skipRoleResolution && sessionId && (requiresActiveSession || role === 'worker')) {
      const cachedSession = getCachedSession({ uid: decodedUid, sessionId, iat });
      if (cachedSession) {
        c.set('user', cachedSession.user);
        return next();
      }
      // Firebase erasure PR 2 batch 11: D1-only session resolution.
      const d1Database = (c.env?.DB as D1Db) ?? null;
      const resolution = await resolveWorkerSessionUser(decodedUid, sessionId, workerSessionDefinition(role) ? role : undefined, d1Database);
      if (!resolution.user) {
        return c.json({ success: false, error: resolution.error }, 401);
      }
      setCachedSession({ uid: decodedUid, sessionId, iat }, resolution.user);
      c.set('user', resolution.user);
      return next();
    }

    c.set('user', {
      uid: decodedUid,
      role,
      garageId,
      entityId
    });
    return next();
  } catch (err: unknown) {
    return c.json({ success: false, error: 'INVALID_TOKEN', message: (err as ErrorLike | null | undefined)?.message || 'Token verification failed' }, 401);
  }
};

// Re-export helpers used by the route handlers
export {
  workerSessionDefinition,
};

// Re-export all imports that the route handlers also need
export {
  cleanPin,
  verifyPinMatch,
  isValidSessionId,
  isNewPinFormat,
  validateNewPin,
  hashSessionId,
  toSessionSummary,
  canInvalidateAllSessions,
  checkWorkerPinRateLimit,
  resetWorkerPinRateLimit,
};
