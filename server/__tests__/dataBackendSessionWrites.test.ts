/**
 * Phase 3 PR 7 — dual-backend parity for the Worker session lifecycle:
 * PIN login claim, session resolution inside requireWorkerAuth, device
 * listing/revocation, admin PIN management + claim, validate-or-refresh
 * heartbeat, release (self/admin), and the fleet-wide invalidate-all sweep.
 *
 * The same scenario is seeded against Firestore (MockFirestore) and D1
 * (TestD1), then the same requests run through the same app instance with
 * only DATA_BACKEND/DB differing. Responses and persisted session state
 * must match — the device record is the authentication record on both
 * backends, and the entity row only ever gates on existence.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders, WORKER_TEST_SESSION_TOKEN_SECRET } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { upsertSession } from '../db/repos/sessions';
import { saveEntityPinD1 } from '../db/writePort/pinRepo';
import { saveEntityPin } from '../pinRepository';
import { hashPinWithUniqueSalt, computeLookupHash } from '../pinCrypto';
import { mintSessionToken } from '../sessionTokens';
import { hashSessionId } from '../auth/sessionMarkers';

const mockDb = new MockFirestore();

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }), delete: () => ({ __op: 'delete' }) },
}));

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const ADMIN_PIN = '13579';
const NEW_ADMIN_PIN = '97531';
const DELEGATE_PIN = '24680';

const alwaysAllowPinRateLimiter = () => ({
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async () => new Response(JSON.stringify({ success: true, allowed: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  })
});

const workerEnv = {
  SESSION_TOKEN_SECRET: WORKER_TEST_SESSION_TOKEN_SECRET,
  PIN_RATE_LIMITER: alwaysAllowPinRateLimiter()
};

const mint = async (claims: { uid: string; role: 'admin' | 'delegate' | 'garage' | 'worker'; garageId?: string | null; deviceId: string }): Promise<string> =>
  (await mintSessionToken({ ...claims, garageId: claims.garageId ?? null }, WORKER_TEST_SESSION_TOKEN_SECRET)) as string;

const fetchJson = async (method: string, path: string, token: string, body?: unknown, sessionId?: string) => {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (sessionId) headers['x-session-id'] = sessionId;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await api.fetch(new Request(`http://localhost${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  }), workerEnv);
  return response.json();
};

function seedFirestorePins() {
  mockDb.seed('private_pins/auth_pin', { pin: hashPinWithUniqueSalt(ADMIN_PIN), pinLookupHash: computeLookupHash(ADMIN_PIN) });
  mockDb.seed('delegates/del-1', { id: 'del-1', name: 'مندوب تسعة', phone: '+201000000001', status: 'active' });
  return saveEntityPin('delegates', 'del-1', DELEGATE_PIN);
}

async function seedD1Pins(db: NonNullable<D1BackendTestState['db']>) {
  await db.prepare('INSERT INTO delegates (id, name, phone, status, updatedAt) VALUES (?, ?, ?, ?, ?)')
    .bind('del-1', 'مندوب تسعة', '+201000000001', 'active', Date.now()).run();
  await saveEntityPinD1(db, 'admin_settings', 'auth_pin', ADMIN_PIN);
  await saveEntityPinD1(db, 'delegates', 'del-1', DELEGATE_PIN);
}

/** Volatile-field normalization: D1 NULL = Firestore absent; Date stamps differ per run. */
function normalizeAccount(account: Record<string, unknown> | undefined): Record<string, unknown> {
  const dropped = new Set(['createdAt', 'updatedAt', 'lastSettledAt']);
  return Object.fromEntries(
    Object.entries(account || {}).filter(([key, value]) => value !== null && value !== undefined && !dropped.has(key))
  );
}

const summaryCore = (sessions: Array<any>) =>
  sessions.map((s: any) => ({ id: s.id, isCurrent: s.isCurrent, isActive: s.isActive })).sort((a, b) => a.id.localeCompare(b.id));

describe('Phase 3 PR 7 — dual-backend session lifecycle parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('claims a delegate session via PIN login and the session resolves on authed routes', async () => {
    await seedFirestorePins();
    const fsLogin = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'login-sess-1', pin: DELEGATE_PIN
    });
    expect(fsLogin.success).toBe(true);
    expect(fsLogin.role).toBe('delegate');
    expect(fsLogin.accountId).toBe('del-1');
    expect(fsLogin.sessionClaimed).toBe(true);
    expect(typeof fsLogin.sessionToken).toBe('string');
    expect(normalizeAccount(fsLogin.account)).toEqual(normalizeAccount({ id: 'del-1', name: 'مندوب تسعة', phone: '+201000000001', status: 'active' }));

    const fsToken = await mint({ uid: 'worker-uid', role: 'delegate', deviceId: 'login-sess-1' });
    const fsList = await fetchJson('GET', '/api/auth/sessions', fsToken, undefined, 'login-sess-1');
    expect(fsList.success).toBe(true);
    expect(summaryCore(fsList.sessions)).toEqual([{ id: hashSessionId('login-sess-1'), isCurrent: true, isActive: true }]);

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    const d1Login = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'login-sess-1', pin: DELEGATE_PIN
    });
    expect(d1Login.success).toBe(true);
    expect(d1Login.role).toBe(fsLogin.role);
    expect(d1Login.accountId).toBe(fsLogin.accountId);
    expect(d1Login.sessionClaimed).toBe(true);
    expect(typeof d1Login.sessionToken).toBe('string');
    expect(normalizeAccount(d1Login.account)).toEqual(normalizeAccount(fsLogin.account));

    const d1Token = await mint({ uid: 'worker-uid', role: 'delegate', deviceId: 'login-sess-1' });
    const d1List = await fetchJson('GET', '/api/auth/sessions', d1Token, undefined, 'login-sess-1');
    expect(summaryCore(d1List.sessions)).toEqual(summaryCore(fsList.sessions));
  });

  it('rejects an unknown PIN identically', async () => {
    await seedFirestorePins();
    const fsReject = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'login-sess-1', pin: '00000'
    });
    expect(fsReject.success).toBe(false);

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    const d1Reject = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'login-sess-1', pin: '00000'
    });
    expect(d1Reject).toEqual(fsReject);
  });

  it('checks PIN availability and rotates the admin PIN identically', async () => {
    await seedFirestorePins();
    const fsTaken = await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: DELEGATE_PIN });
    expect(fsTaken).toEqual({ taken: true });
    const fsFree = await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: '99999' });
    expect(fsFree).toEqual({ taken: false });
    const fsRotate = await fetchJson('POST', '/api/admin/update-pin', 'valid-admin-token', { currentPin: ADMIN_PIN, newPin: NEW_ADMIN_PIN });
    expect(fsRotate).toEqual({ success: true });
    const fsNewValid = await fetchJson('POST', '/api/auth/verify-admin-pin', 'valid-admin-token', { pin: NEW_ADMIN_PIN });
    expect(fsNewValid).toEqual({ valid: true });
    const fsOldInvalid = await fetchJson('POST', '/api/auth/verify-admin-pin', 'valid-admin-token', { pin: ADMIN_PIN });
    expect(fsOldInvalid).toEqual({ valid: false });
    expect(mockDb.getDocument('admin_settings/auth_pin')?.pin ?? null).toBeNull();

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: DELEGATE_PIN })).toEqual(fsTaken);
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: '99999' })).toEqual(fsFree);
    expect(await fetchJson('POST', '/api/admin/update-pin', 'valid-admin-token', { currentPin: ADMIN_PIN, newPin: NEW_ADMIN_PIN })).toEqual(fsRotate);
    expect(await fetchJson('POST', '/api/auth/verify-admin-pin', 'valid-admin-token', { pin: NEW_ADMIN_PIN })).toEqual(fsNewValid);
    expect(await fetchJson('POST', '/api/auth/verify-admin-pin', 'valid-admin-token', { pin: ADMIN_PIN })).toEqual(fsOldInvalid);
    const settingsRow = await db.prepare("SELECT pin FROM admin_settings WHERE id = 'auth_pin'").first();
    expect(settingsRow?.pin ?? null).toBeNull();
  });

  it('answers PIN availability from D1 (not Firestore) when DATA_BACKEND=d1', async () => {
    // 2026-12-08 prod incident regression: the check-pin-availability route
    // read Firestore unconditionally, so on D1 every admin garage creation
    // died with SERVER_ERROR before the create request fired. The parity
    // test above could not catch it because both backends were seeded with
    // the SAME pins \u2014 here the backends deliberately disagree, so only the
    // active backend's answer can pass.
    await seedFirestorePins();
    mockDb.seed('delegates/del-fs-only', { id: 'del-fs-only', name: 'مندوب فايرستور', phone: '+201000000009', status: 'active' });
    await saveEntityPin('delegates', 'del-fs-only', '77777');

    const db = createTestD1();
    await seedD1Pins(db);
    await db.prepare('INSERT INTO delegates (id, name, phone, status, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .bind('del-d1-only', 'مندوب ديوان', '+201000000010', 'active', Date.now()).run();
    await saveEntityPinD1(db, 'delegates', 'del-d1-only', '88888');
    d1State.db = db;

    // Taken ONLY in Firestore \u2014 D1 mode must not see it.
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: '77777' })).toEqual({ taken: false });
    // Taken ONLY in D1 \u2014 D1 mode must see it.
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: '88888' })).toEqual({ taken: true });
    // Shared seed still resolves identically on the active backend.
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: DELEGATE_PIN })).toEqual({ taken: true });
  });

  it('claims the admin session (with and without PIN) and lists admin devices identically', async () => {
    await seedFirestorePins();
    const fsClaim = await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-9', pin: ADMIN_PIN
    });
    expect(fsClaim).toEqual({ success: true, sessionClaimed: true });
    const fsReclaim = await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-9'
    });
    expect(fsReclaim).toEqual({ success: true, sessionClaimed: true });
    const fsToken = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'admin-dev-9' });
    const fsList = await fetchJson('GET', '/api/auth/sessions', fsToken, undefined, 'admin-dev-9');
    expect(fsList.success).toBe(true);
    expect(summaryCore(fsList.sessions)).toEqual([
      { id: hashSessionId('admin-dev-9'), isCurrent: true, isActive: true }
    ]);

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-9', pin: ADMIN_PIN
    })).toEqual(fsClaim);
    expect(await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-9'
    })).toEqual(fsReclaim);
    const d1Token = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'admin-dev-9' });
    const d1List = await fetchJson('GET', '/api/auth/sessions', d1Token, undefined, 'admin-dev-9');
    expect(summaryCore(d1List.sessions)).toEqual([
      { id: hashSessionId('test-active-admin'), isCurrent: false, isActive: true },
      { id: hashSessionId('admin-dev-9'), isCurrent: true, isActive: true }
    ]);
  });

  it('revokes another device by hashed key and keeps the caller signed in', async () => {
    await seedFirestorePins();
    await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', { uid: 'admin-uid', sessionId: 'admin-dev-5', pin: ADMIN_PIN });
    const targetKey = hashSessionId('admin-dev-5');
    const fsRevoke = await fetchJson('DELETE', `/api/auth/sessions/${targetKey}`, 'valid-admin-token');
    expect(fsRevoke).toEqual({ success: true, revokedSession: targetKey, wasCurrent: false });
    const fsToken = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'admin-dev-5' });
    const fsGhost = await fetchJson('GET', '/api/auth/sessions', fsToken, undefined, 'admin-dev-5');
    expect(fsGhost.success).toBe(false);
    expect(fsGhost.error).toBe('SESSION_REVOKED');
    const fsCurrentToken = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'test-active-admin' });
    const fsAfter = await fetchJson('GET', '/api/auth/sessions', fsCurrentToken, undefined, 'test-active-admin');
    expect(summaryCore(fsAfter.sessions)).toEqual([
      { id: hashSessionId('admin-dev-5'), isCurrent: false, isActive: false }
    ]);

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', { uid: 'admin-uid', sessionId: 'admin-dev-5', pin: ADMIN_PIN });
    expect(await fetchJson('DELETE', `/api/auth/sessions/${targetKey}`, 'valid-admin-token')).toEqual(fsRevoke);
    const d1Token = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'admin-dev-5' });
    const d1Ghost = await fetchJson('GET', '/api/auth/sessions', d1Token, undefined, 'admin-dev-5');
    expect(d1Ghost.success).toBe(false);
    expect(d1Ghost.error).toBe('SESSION_REVOKED');
    const d1CurrentToken = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'test-active-admin' });
    const d1After = await fetchJson('GET', '/api/auth/sessions', d1CurrentToken, undefined, 'test-active-admin');
    expect(summaryCore(d1After.sessions)).toEqual([
      { id: hashSessionId('test-active-admin'), isCurrent: true, isActive: true },
      { id: hashSessionId('admin-dev-5'), isCurrent: false, isActive: false }
    ]);
  });

  it('heartbeats validate-or-refresh and expires a stale session identically', async () => {
    await seedFirestorePins();
    const heartbeatStartedAt = Date.now();
    const fsValid = await fetchJson('POST', '/api/auth/validate-or-refresh-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'test-active-delegate', role: 'delegate'
    });
    expect(fsValid).toEqual({ success: true, valid: true });
    const fsDoc = mockDb.getDocument('delegate_sessions/delegate-uid/sessions/test-active-delegate');
    expect(new Date(fsDoc.lastActive).getTime()).toBeGreaterThanOrEqual(heartbeatStartedAt);
    const fsMissing = await fetchJson('POST', '/api/auth/validate-or-refresh-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'nope', role: 'delegate'
    });
    expect(fsMissing).toEqual({ success: false, valid: false, error: 'SESSION_NOT_FOUND' });

    const staleMs = Date.now() - 25 * 60 * 60 * 1000;
    mockDb.seed('delegate_sessions/stale-uid-1/sessions/stale-sess', {
      uid: 'stale-uid-1', role: 'delegate', entityId: 'del-1', sessionId: 'stale-sess', isActive: true, lastActive: new Date(staleMs)
    });
    const fsStaleToken = await mint({ uid: 'stale-uid-1', role: 'delegate', deviceId: 'stale-sess' });
    const fsExpired = await fetchJson('POST', '/api/auth/validate-or-refresh-session', fsStaleToken, {
      uid: 'stale-uid-1', sessionId: 'stale-sess', role: 'delegate'
    });
    expect(fsExpired).toEqual({ success: false, valid: false, error: 'SESSION_EXPIRED' });
    expect(mockDb.getDocument('delegate_sessions/stale-uid-1/sessions/stale-sess')?.isActive).toBe(false);

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'test-active-delegate', role: 'delegate'
    })).toEqual(fsValid);
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'nope', role: 'delegate'
    })).toEqual(fsMissing);
    await upsertSession(db, {
      role: 'delegate', uid: 'stale-uid-1', sessionId: 'stale-sess', entityId: 'del-1',
      isActive: true, lastActive: staleMs, updatedAt: staleMs
    });
    const d1StaleToken = await mint({ uid: 'stale-uid-1', role: 'delegate', deviceId: 'stale-sess' });
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', d1StaleToken, {
      uid: 'stale-uid-1', sessionId: 'stale-sess', role: 'delegate'
    })).toEqual(fsExpired);
    const staleRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'stale-uid-1' AND sessionId = 'stale-sess'").first();
    expect(Number(staleRow?.isActive)).toBe(0);
  });

  it('releases sessions: self-release, unauthorized cross-uid, and admin-authorized kick', async () => {
    await seedFirestorePins();
    const fsSelf = await fetchJson('POST', '/api/auth/release-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'test-active-delegate', role: 'delegate'
    });
    expect(fsSelf).toEqual({ success: true });
    expect(mockDb.records.get('delegate_sessions/delegate-uid/sessions/test-active-delegate')?.isActive).toBe(false);
    const fsForbidden = await fetchJson('POST', '/api/auth/release-session', 'valid-garage-token-g1', {
      uid: 'delegate-uid', sessionId: 'del-sess-2', role: 'delegate'
    });
    expect(fsForbidden.success).toBe(false);
    expect(fsForbidden.error).toBe('FORBIDDEN: Unauthorized session release');
    mockDb.seed('delegate_sessions/delegate-uid/sessions/del-sess-2', {
      uid: 'delegate-uid', role: 'delegate', entityId: 'del-1', sessionId: 'del-sess-2', isActive: true, lastActive: new Date()
    });
    mockDb.seed('admin_sessions/admin-uid', { isActive: true });
    const fsKick = await fetchJson('POST', '/api/auth/release-session', 'valid-admin-token', {
      uid: 'delegate-uid', sessionId: 'del-sess-2', role: 'delegate'
    });
    expect(fsKick).toEqual({ success: true });
    expect(mockDb.getDocument('delegate_sessions/delegate-uid/sessions/del-sess-2')?.isActive).toBe(false);

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/release-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'test-active-delegate', role: 'delegate'
    })).toEqual(fsSelf);
    const selfRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'delegate-uid' AND sessionId = 'test-active-delegate'").first();
    expect(Number(selfRow?.isActive)).toBe(0);
    const d1Forbidden = await fetchJson('POST', '/api/auth/release-session', 'valid-garage-token-g1', {
      uid: 'delegate-uid', sessionId: 'del-sess-2', role: 'delegate'
    });
    expect(d1Forbidden.success).toBe(false);
    expect(d1Forbidden.error).toBe('FORBIDDEN: Unauthorized session release');
    await upsertSession(db, {
      role: 'delegate', uid: 'delegate-uid', sessionId: 'del-sess-2', entityId: 'del-1',
      isActive: true, lastActive: Date.now(), updatedAt: Date.now()
    });
    expect(await fetchJson('POST', '/api/auth/release-session', 'valid-admin-token', {
      uid: 'delegate-uid', sessionId: 'del-sess-2', role: 'delegate'
    })).toEqual(fsKick);
    const kickedRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'delegate-uid' AND sessionId = 'del-sess-2'").first();
    expect(Number(kickedRow?.isActive)).toBe(0);
  });

  it('releases the admin session and sweeps all sessions fleet-wide (invalidate-all)', async () => {
    await seedFirestorePins();
    await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', { uid: 'admin-uid', sessionId: 'admin-dev-8', pin: ADMIN_PIN });
    const fsRelease = await fetchJson('POST', '/api/auth/release-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-8'
    });
    expect(fsRelease).toEqual({ success: true });
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/admin-dev-8')?.isActive).toBe(false);

    mockDb.seed('admin_sessions/legacy-1', { uid: 'legacy-1', sessionId: 'ls1', isActive: true });
    mockDb.seed('delegate_sessions/legacy-2', { uid: 'legacy-2', sessionId: 'ls2', isActive: true });
    const fsSweep = await fetchJson('POST', '/api/auth/invalidate-all-sessions', 'valid-admin-token');
    expect(fsSweep).toEqual({ success: true, invalidatedSessions: 2 });
    expect(mockDb.getDocument('admin_sessions/legacy-1')?.isActive).toBe(false);
    expect(mockDb.getDocument('delegate_sessions/legacy-2')?.isActive).toBe(false);

    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', { uid: 'admin-uid', sessionId: 'admin-dev-8', pin: ADMIN_PIN });
    expect(await fetchJson('POST', '/api/auth/release-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-8'
    })).toEqual(fsRelease);
    const releasedRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'admin-dev-8'").first();
    expect(Number(releasedRow?.isActive)).toBe(0);

    await upsertSession(db, { role: 'admin', uid: 'legacy-1', sessionId: 'ls1', isActive: true, lastActive: Date.now(), updatedAt: Date.now() });
    await upsertSession(db, { role: 'delegate', uid: 'legacy-2', sessionId: 'ls2', isActive: true, lastActive: Date.now(), updatedAt: Date.now() });
    const activeBefore = await db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE isActive = 1').first();
    const d1Sweep = await fetchJson('POST', '/api/auth/invalidate-all-sessions', 'valid-admin-token');
    expect(d1Sweep).toEqual({ success: true, invalidatedSessions: Number(activeBefore?.c) });
    const activeAfter = await db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE isActive = 1').first();
    expect(Number(activeAfter?.c)).toBe(0);
    const activeIndex = await db.prepare('SELECT COUNT(*) AS c FROM session_index WHERE isActive = 1').first();
    expect(Number(activeIndex?.c)).toBe(0);
  });

  it('revokes every session of a deleted account on heartbeat', async () => {
    mockDb.seed('delegate_sessions/ghost-uid/sessions/ghost-sess', {
      uid: 'ghost-uid', role: 'delegate', entityId: 'ghost-del', sessionId: 'ghost-sess', isActive: true, lastActive: new Date()
    });
    const fsToken = await mint({ uid: 'ghost-uid', role: 'delegate', deviceId: 'ghost-sess' });
    const fsRevoked = await fetchJson('POST', '/api/auth/validate-or-refresh-session', fsToken, {
      uid: 'ghost-uid', sessionId: 'ghost-sess', role: 'delegate'
    });
    expect(fsRevoked).toEqual({ success: false, valid: false, error: 'SESSION_REVOKED' });
    expect(mockDb.getDocument('delegate_sessions/ghost-uid/sessions/ghost-sess')?.isActive).toBe(false);

    const db = createTestD1();
    d1State.db = db;
    await upsertSession(db, {
      role: 'delegate', uid: 'ghost-uid', sessionId: 'ghost-sess', entityId: 'ghost-del',
      isActive: true, lastActive: Date.now(), updatedAt: Date.now()
    });
    const d1Token = await mint({ uid: 'ghost-uid', role: 'delegate', deviceId: 'ghost-sess' });
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', d1Token, {
      uid: 'ghost-uid', sessionId: 'ghost-sess', role: 'delegate'
    })).toEqual(fsRevoked);
    const ghostRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'ghost-uid' AND sessionId = 'ghost-sess'").first();
    expect(Number(ghostRow?.isActive)).toBe(0);
  });
});
