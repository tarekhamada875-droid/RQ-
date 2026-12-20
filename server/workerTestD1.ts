/**
 * D1-backend test harness (Phase 3 PR 6).
 *
 * Composes with installWorkerTestSessionHeaders: this wrapper injects the
 * TestD1 instance into the request env ONLY while `state.db` is set — when
 * it is null the request runs without a D1 binding. That lets one test file
 * drive the same scenario against D1 and compare responses.
 */
import type { TestD1 } from './db/testD1';
import { mintSessionToken } from './sessionTokens';
import { hashSessionId } from './auth/sessionMarkers';
import { upsertSession, upsertSessionIndex } from './db/repos/sessions';

export interface D1BackendTestState {
  db: TestD1 | null;
}

export function installD1BackendEnv(api: { fetch: (...args: any[]) => any }, state: D1BackendTestState) {
  const originalFetch = api.fetch.bind(api);
  api.fetch = async (input: any, ...rest: any[]) => {
    if (!(input instanceof Request)) return originalFetch(input, ...rest);
    const callerEnv = (rest[0] || {}) as Record<string, unknown>;
    if (!state.db) return originalFetch(input, ...rest);
    const env = { ...callerEnv, DB: state.db };
    return originalFetch(input, env, ...rest.slice(1));
  };
}

/**
 * Adapt integration requests with role-claim test tokens to realistic active
 * sessions: the recognized synthetic Bearer is REPLACED with a real HMAC
 * session token minted for the same principal, and the matching
 * SESSION_TOKEN_SECRET is merged into the request env — so the auth
 * middleware exercises the production session-token path, not a mock.
 * Session and entity fixtures are seeded into D1 only (the production auth
 * middleware resolves everything from D1).
 * Principals with a default active session (admin/delegate/garage) get D1
 * session rows seeded while `state.db` is set.
 * Supplying x-session-id explicitly always takes precedence: the token is
 * minted with deviceId = the header value (empty header → a dead-session id
 * with no documents), and no fixtures are seeded — so revoked/missing-session
 * and worker-resolution cases remain testable.
 * Worker and viewer principals have no default session: their tokens are
 * minted against a dead-session id (worker → SESSION_REVOKED; viewer's role
 * has no session infrastructure, so route-level authorization applies).
 */
export const WORKER_TEST_SESSION_TOKEN_SECRET = 'rq-worker-test-session-token-secret-0123456789abcdef';

interface TestPrincipal {
  uid: string;
  role: 'admin' | 'delegate' | 'garage' | 'worker' | 'viewer';
  entityId: string;
  garageId?: string;
  sessions?: string;
  entityCollection?: string;
  sessionId?: string;
}

export function installWorkerTestSessionHeaders(api: { fetch: (...args: any[]) => any }, state: D1BackendTestState) {
  const originalFetch = api.fetch.bind(api);
  api.fetch = async (input: any, ...rest: any[]) => {
    if (!(input instanceof Request)) return originalFetch(input, ...rest);
    const token = (input.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    let principal: TestPrincipal | undefined;
    if (token === 'valid-admin-token' || token === 'admin-token') principal = { uid: 'admin-uid', role: 'admin', entityId: 'auth_pin', sessions: 'admin_sessions', entityCollection: 'admin_settings', sessionId: 'test-active-admin' };
    else if (token === 'valid-delegate-token' || token === 'valid-delegate-token-delegate-a' || token === 'delegate-token') principal = { uid: 'delegate-uid', role: 'delegate', entityId: token.endsWith('-delegate-a') ? 'delegate-a' : 'delegate-uid', sessions: 'delegate_sessions', entityCollection: 'delegates', sessionId: 'test-active-delegate' };
    else if (token === 'valid-worker-token' || token === 'worker-token') principal = { uid: 'worker-uid', role: 'worker', entityId: 'worker-uid' };
    else if (token === 'valid-viewer-token' || token === 'viewer-token') principal = { uid: 'viewer-uid', role: 'viewer', entityId: 'viewer-uid' };
    else {
      const garageRelogin = token.match(/^valid-garage-relogin-token-(.+)$/);
      const garage = token.match(/^valid-garage-token-(.+)$/);
      if (garageRelogin) principal = { uid: `garage-relogin-uid-${garageRelogin[1]}`, role: 'garage', entityId: garageRelogin[1], garageId: garageRelogin[1], sessions: 'garage_sessions', entityCollection: 'garages', sessionId: `test-active-garage-relogin-${garageRelogin[1]}` };
      else if (garage) principal = { uid: `garage-uid-${garage[1]}`, role: 'garage', entityId: garage[1], garageId: garage[1], sessions: 'garage_sessions', entityCollection: 'garages', sessionId: `test-active-garage-${garage[1]}` };
    }
    if (!principal) return originalFetch(input, ...rest);

    const explicitSessionHeader = input.headers.has('x-session-id');
    const explicitSessionId = (input.headers.get('x-session-id') || '').trim();
    let deviceId: string;
    let seedDefaultSession = false;
    if (explicitSessionHeader) {
      deviceId = explicitSessionId || `dead-session-${principal.uid}`;
    } else if (principal.sessionId) {
      deviceId = principal.sessionId;
      seedDefaultSession = true;
    } else {
      deviceId = `dead-session-${principal.uid}`;
    }

    if (seedDefaultSession && state.db) {
      const d1 = state.db;
      const now = Date.now();
      await upsertSession(d1, {
        role: principal.role,
        uid: principal.uid,
        sessionId: principal.sessionId!,
        entityId: principal.entityId,
        garageId: principal.garageId ?? null,
        isActive: true,
        lastActive: now,
        createdAt: now,
        updatedAt: now
      });
      await upsertSessionIndex(d1, {
        id: hashSessionId(`${principal.uid}:${principal.sessionId}`),
        uid: principal.uid,
        sessionHash: hashSessionId(principal.sessionId!),
        role: principal.role,
        entityCollection: principal.entityCollection ?? null,
        entityId: principal.entityId,
        garageId: principal.garageId ?? null,
        isActive: true,
        lastActive: now,
        updatedAt: now
      });
      if (principal.role === 'admin') {
        await d1.prepare('INSERT OR IGNORE INTO admin_settings (id, updatedAt) VALUES (?, ?)').bind('auth_pin', now).run();
      }
      if (principal.role === 'delegate') {
        await d1.prepare('INSERT OR IGNORE INTO delegates (id, updatedAt) VALUES (?, ?)').bind(principal.entityId, now).run();
      }
      if (principal.role === 'garage') {
        await d1.prepare('INSERT OR IGNORE INTO garages (id, updatedAt) VALUES (?, ?)').bind(principal.entityId, now).run();
      }
    }

    const callerEnv = rest[0] || {};
    const effectiveSecret = (callerEnv as Record<string, unknown>).SESSION_TOKEN_SECRET !== undefined
      ? (callerEnv as Record<string, unknown>).SESSION_TOKEN_SECRET as string
      : WORKER_TEST_SESSION_TOKEN_SECRET;
    const sessionToken = await mintSessionToken(
      { uid: principal.uid, role: principal.role, garageId: principal.garageId || null, deviceId },
      effectiveSecret
    );
    const headers = new Headers(input.headers);
    headers.set('authorization', `Bearer ${sessionToken}`);
    if (seedDefaultSession && principal.sessionId) {
      headers.set('x-session-id', principal.sessionId);
    }
    const env = { ...callerEnv, SESSION_TOKEN_SECRET: effectiveSecret };
    return originalFetch(new Request(input, { headers }), env, ...rest.slice(1));
  };
}
