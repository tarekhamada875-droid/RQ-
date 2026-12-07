/**
 * Session infrastructure — auth middleware, session index management,
 * and session resolution helpers.
 *
 * Extracted from workerSessionRoutes.ts (Wave 6b). This module owns:
 *   - requireWorkerAuth (the auth middleware used by every protected route)
 *   - Session-index helpers (writeSessionIndex, updateSessionIndex,
 *     resolveWorkerSessionUser)
 *   - Worker session definitions (role → collection mapping)
 *
 * workerSessionRoutes.ts imports requireWorkerAuth and the helpers
 * from here. Other route-registration modules (garageRoutes, vehicleRoutes,
 * etc.) also import requireWorkerAuth from here.
 */
import type { WorkerUser } from './cloudflareWorker';
import { adminDb } from './firebaseAdmin';
import { getSessionTokenSecret, looksLikeSessionToken, verifySessionToken, type SessionTokenClaims } from './sessionTokens';
import { isValidBackendOperatorToken } from './backendOperatorToken';
import { cleanPin, normalizePhone, verifyPinMatch, verifyDocMatch } from './pinCrypto';
import { queryAccountWherePin, queryDelegatesWherePhone, getAdminPin, checkPinAvailabilityAcrossAll, saveEntityPin } from './pinRepository';
import { isNewPinFormat, validateNewPin, isValidSessionId } from './validation';
import { hashSessionId, toSessionSummary } from './auth/sessionMarkers';
import { canInvalidateAllSessions } from './domain/authorization';
import { checkWorkerPinRateLimit, resetWorkerPinRateLimit } from './workerPinRateLimiter';
import { getCachedRole, setCachedRole, getCachedSession, setCachedSession } from './authCache';
import { resolveDataBackend } from './dataBackend';
import { resolveWorkerSessionUserD1, WORKER_SESSION_DEFINITIONS } from './db/writePort/sessionWrites';
import type { D1Db } from './db/repos/rows';

export interface WorkerAuthMiddleware {
  (c: any, next: () => Promise<void>, options?: { skipRoleResolution?: boolean }): Promise<any | void>;
}

/**
 * The one idle window every Worker session lives inside (owner decision,
 * multi-device model 2026-11-29): a session is valid only while
 * now − lastActive is within this bound. Exported as the single source of
 * truth — the auth middleware, the validate/heartbeat route, the
 * Firestore-rules freshness backstop (C1) and the nightly anon-auth cleanup
 * guard (A5) all mean the SAME 24 hours; nobody restates their own copy.
 */
export const SESSION_IDLE_EXPIRY_MS = 24 * 60 * 60 * 1000;

function workerSessionDefinition(role: string | undefined) {
  return role ? WORKER_SESSION_DEFINITIONS[role] : undefined;
}

const SESSION_INDEX_COLLECTION = 'session_index';

function sessionIndexPath(uid: string, sessionId: string): string {
  return `${SESSION_INDEX_COLLECTION}/${hashSessionId(`${uid}:${sessionId}`)}`;
}

function writeSessionIndex(transaction: any | null, sessionData: Record<string, any>): void {
  if (!sessionData.uid || !sessionData.sessionId || !sessionData.role) return;
  const definition = workerSessionDefinition(sessionData.role);
  if (!definition) return;

  const indexData = {
    uid: sessionData.uid,
    sessionHash: hashSessionId(sessionData.sessionId),
    role: sessionData.role,
    entityCollection: definition.entity,
    entityId: sessionData.entityId || '',
    garageId: sessionData.garageId || null,
    displayName: sessionData.displayName || null,
    isActive: sessionData.isActive === true,
    lastActive: sessionData.lastActive || new Date(),
    updatedAt: new Date()
  };
  const indexRef = adminDb!.doc(sessionIndexPath(sessionData.uid, sessionData.sessionId));
  // C2: login claims nothing anymore, so the index write no longer needs the
  // claim transaction. transaction === null means a plain contention-free set
  // (the index doc is keyed by uid+sessionId — no read-modify-write anywhere).
  if (transaction) {
    transaction.set(indexRef, indexData, { merge: true });
  } else {
    indexRef.set(indexData, { merge: true });
  }
}

function updateSessionIndex(uid: string, sessionId: string, updates: Record<string, any>): Promise<any> {
  return adminDb.doc(sessionIndexPath(uid, sessionId)).set({ ...updates, updatedAt: new Date() }, { merge: true });
}

/**
 * Compute the entity's activeSessionIds after claiming `sessionId`.
 *
 * REMOVED (C2, owner decision 2026-11-29: one PIN may be live on several
 * devices). The claim/evict machinery — including the stale-probe prune that
 * once protected daily-use devices from overflow eviction (2026-11-13
 * incident) — no longer exists. Login writes only the device doc, the root
 * session doc, and the session_index; the entity doc is never touched.
 */

async function resolveWorkerSessionUser(
  uid: string,
  sessionId: string,
  expectedRole?: string,
  d1?: D1Db | null
): Promise<{ user: WorkerUser; error?: never } | { user?: never; error: 'SESSION_REVOKED' | 'SESSION_EXPIRED' }> {
  if (!uid || !sessionId) return { error: 'SESSION_REVOKED' };

  // PR 7 (2026-12-06): under the D1 backend the session rows live in the
  // sessions/session_index tables — same indexed path, same legacy walk.
  if (d1) return resolveWorkerSessionUserD1(d1, uid, sessionId, expectedRole, SESSION_IDLE_EXPIRY_MS);

  if (!adminDb) return { error: 'SESSION_REVOKED' };

  const indexedSessionSnap = await adminDb.doc(sessionIndexPath(uid, sessionId)).get();
  if (indexedSessionSnap.exists) {
    const indexData = indexedSessionSnap.data() || {};
    const indexedRole = typeof indexData.role === 'string' ? indexData.role : '';
    const indexedDefinition = workerSessionDefinition(indexedRole);
    const roleMatches = !expectedRole || expectedRole === indexedRole;
    const indexMatches = indexData.uid === uid
      && indexData.sessionHash === hashSessionId(sessionId)
      && indexData.isActive === true
      && roleMatches
      && indexedDefinition
      && indexData.entityCollection === indexedDefinition.entity
      && typeof indexData.entityId === 'string'
      && indexData.entityId.length > 0;

    if (indexMatches) {
      // The device-doc read and the entity read both derive their paths from
      // the session_index doc alone (never from each other), so they are
      // issued together instead of serially. This removes one serial
      // Firestore round-trip from every cache-miss auth. On rare failure
      // paths (revoked/expired session) the entity read is wasted —
      // accepted: the hot path is what matters, and the failure path aborts
      // right after anyway.
      const entityId = indexedRole === 'admin' ? 'auth_pin' : indexData.entityId;
      const [indexedDeviceSnap, entitySnap] = await Promise.all([
        adminDb.doc(`${indexedDefinition.sessions}/${uid}/sessions/${sessionId}`).get(),
        adminDb.doc(`${indexedDefinition.entity}/${entityId}`).get()
      ]);
      if (indexedDeviceSnap.exists) {
        const sessionData = indexedDeviceSnap.data() || {};
        const sessionRoleMatches = sessionData.role ? sessionData.role === indexedRole : true;
        if (sessionData.uid === uid && sessionData.isActive === true && sessionData.sessionId === sessionId && sessionRoleMatches) {
          const rawLastActive = sessionData.lastActive || indexData.lastActive;
          const lastActive = rawLastActive?.toDate
            ? rawLastActive.toDate().getTime()
            : new Date(rawLastActive || 0).getTime();
          if (!Number.isFinite(lastActive) || !lastActive || Date.now() - lastActive > SESSION_IDLE_EXPIRY_MS) {
            console.info('[Worker Auth] session resolution', { path: 'indexed', outcome: 'expired', role: indexedRole });
            return { error: 'SESSION_EXPIRED' };
          }

          // Device-doc authority (2026-11-13 incident): the per-device session
          // doc above is the authentication record — it is Worker-written and
          // has no shared-doc contention. The entity doc's activeSessionIds
          // array is advisory bookkeeping maintained by the same
          // claim/release transactions, but several of its writers are
          // non-transactional read-modify-writes, so a lost update there must
          // never log out a live device. Only the entity's EXISTENCE is
          // required here (deleted/disabled account). Real revocation
          // deactivates the device doc itself (release-session,
          // DELETE /api/auth/sessions/:key, invalidate-all-sessions), which is
          // what the isActive check above already enforces.
          if (entitySnap.exists) {
            let garageId = sessionData.garageId || indexData.garageId || (indexedRole === 'garage' ? entityId : null);
            let displayName = sessionData.displayName || indexData.displayName || '';
            console.info('[Worker Auth] session resolution', { path: 'indexed', outcome: 'hit', role: indexedRole });
            return {
              user: {
                uid,
                role: indexedRole,
                garageId,
                entityId,
                displayName: displayName || undefined
              }
            };
          }
        }
      }
    }
  }

  console.info('[Worker Auth] session resolution', { path: 'legacy', outcome: 'fallback', expectedRole: expectedRole || 'any' });

  const roleEntries: Array<[string, { sessions: string; entity: string }]> = expectedRole && workerSessionDefinition(expectedRole)
    ? [[expectedRole, WORKER_SESSION_DEFINITIONS[expectedRole]]]
    : Object.entries(WORKER_SESSION_DEFINITIONS);

  for (const [role, definition] of roleEntries) {
    // Root session docs are retired (#937): the device doc is the only auth
    // record. Legacy root-only sessions all predate the 24h idle window and
    // are expired regardless.
    const deviceRef = adminDb.doc(`${definition.sessions}/${uid}/sessions/${sessionId}`);
    const deviceSnap = await deviceRef.get();
    if (!deviceSnap.exists) continue;

    const sessionData = deviceSnap.data() || {};
    if (sessionData.uid !== uid || sessionData.isActive !== true || sessionData.sessionId !== sessionId || (sessionData.role && sessionData.role !== role)) continue;

    const rawLastActive = sessionData.lastActive;
    const lastActive = rawLastActive?.toDate
      ? rawLastActive.toDate().getTime()
      : new Date(rawLastActive || 0).getTime();
    if (!Number.isFinite(lastActive) || !lastActive || Date.now() - lastActive > SESSION_IDLE_EXPIRY_MS) {
      return { error: 'SESSION_EXPIRED' };
    }

    const entityId = role === 'admin' ? 'auth_pin' : sessionData.entityId || '';
    if (!entityId) continue;
    // Device-doc authority (see the indexed path above): the entity marker is
    // advisory bookkeeping, not an auth gate. Only existence is required.
    const entitySnap = await adminDb.doc(`${definition.entity}/${entityId}`).get();
    if (!entitySnap.exists) continue;

    let garageId = sessionData.garageId || (role === 'garage' ? entityId : null);
    let displayName = sessionData.displayName || '';

    return {
      user: {
        uid,
        role,
        garageId,
        entityId,
        displayName: displayName || undefined
      }
    };
  }

  return { error: 'SESSION_REVOKED' };
}

// Helper: Worker Authentication Middleware
export const requireWorkerAuth: WorkerAuthMiddleware = async function requireWorkerAuth(
  c: any,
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

  // Phase 1 (PR 3, 2026-12-06): Worker-issued session tokens are the ONLY
  // credential. The legacy Firebase ID-token fallback was deleted along with
  // the RS256/JWK verifier in firebaseWorkerAdmin.ts — the browser flipped to
  // session tokens in PR 2, so anything that is not a two-segment session
  // token is rejected outright. A missing SESSION_TOKEN_SECRET is a server
  // misconfiguration: fail closed with 503 so the deploy is loud (the
  // production-gate workflow provisions the secret automatically).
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
    const decodedUid = (decoded as any).uid || (decoded as any).user_id || (decoded as any).sub || '';
    let role = (decoded as any).role || 'worker';
    let garageId = (decoded as any).garageId || null;
    const entityId = (decoded as any).entityId || decodedUid;
    // PR-F: token iat (issued-at, Unix seconds) is the cache invalidation
    // boundary. Token rotation (hourly) produces a new iat → new cache key,
    // so we never serve stale role info from a previous token. Firebase ID
    // tokens always carry iat as a number; the fallback `0` only kicks in
    // for synthetic test tokens that skip verification. Session tokens carry
    // their own iat in the same units.
    const iat = typeof (decoded as any).iat === 'number' ? (decoded as any).iat : 0;

    if (!options.skipRoleResolution && adminDb && (!role || role === 'worker')) {
      // PR-F: check the role cache before doing up to 2 Firestore reads
      // (admins + garages).
      // Cache hit → 0 Firestore reads for role resolution.
      const cached = getCachedRole({ uid: decodedUid, iat });
      if (cached) {
        role = cached.role;
        garageId = cached.garageId;
        // entityId from cache; falls back to decodedUid for admin (auth_pin case).
        // We don't overwrite entityId here because the cache stores it correctly.
      } else {
        const adminDoc = await adminDb.doc(`admins/${decodedUid}`).get();
        if (adminDoc.exists) {
          role = 'admin';
        } else {
          const garageDoc = await adminDb.doc(`garages/${decodedUid}`).get();
          if (garageDoc.exists) {
            role = 'garage';
            garageId = decodedUid;
          }
        }
        // PR-F: populate the cache. entityId from the decoded token is the
        // authoritative value (admin → auth_pin mapping is handled in
        // resolveWorkerSessionUser, not here).
        setCachedRole({ uid: decodedUid, iat }, { role, garageId, entityId });
      }
    }

    // The signed deviceId is authoritative for session tokens; the
    // x-session-id header remains the source for the legacy Firebase path
    // (and is still read by route handlers such as device-session listing).
    const sessionId = sessionClaims?.deviceId || (c.req.header('x-session-id') || '').trim();
    const requiresActiveSession = Boolean(workerSessionDefinition(role));
    if (!options.skipRoleResolution && (requiresActiveSession || role === 'worker') && !sessionId) {
      return c.json({ success: false, error: 'SESSION_REVOKED' }, 401);
    }
    // Only roles that actually own session infrastructure (admin/delegate/
    // garage, plus the worker bootstrap role) resolve a device session. A
    // viewer-role token has no session collection to consult — its claims are
    // the credential, and route-level authorization decides what it may touch.
    if (!options.skipRoleResolution && sessionId && (requiresActiveSession || role === 'worker')) {
      // PR-F: check the session cache before doing the session reads.
      // Cache hit → 0 Firestore reads for session resolution. The cached
      // WorkerUser is returned directly (no entity-doc re-validation) —
      // session revocation is eventually-consistent within the 5-minute
      // cache TTL (owner-approved tradeoff, 2026-11-29: a kicked device can
      // pass cached auth for up to 5 minutes; the role cache has had the
      // same 5-minute window since PR-F).
      const cachedSession = getCachedSession({ uid: decodedUid, sessionId, iat });
      if (cachedSession) {
        c.set('user', cachedSession.user);
        return next();
      }
      const d1Database = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      const resolution = await resolveWorkerSessionUser(decodedUid, sessionId, workerSessionDefinition(role) ? role : undefined, d1Database);
      if (!resolution.user) {
        return c.json({ success: false, error: resolution.error }, 401);
      }
      // PR-F: populate the session cache. The cached user is the resolved
      // WorkerUser, which includes role/garageId/entityId/displayName.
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
  } catch (err: any) {
    return c.json({ success: false, error: 'INVALID_TOKEN', message: err?.message || 'Token verification failed' }, 401);
  }
};

// Re-export helpers used by the route handlers
export {
  writeSessionIndex,
  updateSessionIndex,
  resolveWorkerSessionUser,
  workerSessionDefinition,
  WORKER_SESSION_DEFINITIONS,
  sessionIndexPath,
};

// Re-export all imports that the route handlers also need
export {
  cleanPin,
  normalizePhone,
  verifyPinMatch,
  verifyDocMatch,
  queryAccountWherePin,
  queryDelegatesWherePhone,
  getAdminPin,
  checkPinAvailabilityAcrossAll,
  saveEntityPin,
  isValidSessionId,
  isNewPinFormat,
  validateNewPin,
  hashSessionId,
  toSessionSummary,
  canInvalidateAllSessions,
  checkWorkerPinRateLimit,
  resetWorkerPinRateLimit,
};
