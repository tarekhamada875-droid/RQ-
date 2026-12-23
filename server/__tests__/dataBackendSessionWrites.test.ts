/**
 * Phase 3 PR 7 — session lifecycle coverage for the Worker session routes.
 *
 * Firebase erasure PR 2 batch 9 (2026-12-08): the session routes are
 * D1-only, so the former Firestore parity legs were
 * deleted and the D1 responses are pinned literals.
 *
 * The device record is the authentication record, and the entity row gates
 * existence plus garage authentication eligibility.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders, WORKER_TEST_SESSION_TOKEN_SECRET } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { upsertSession } from '../db/repos/sessions';
import { insertGarage } from '../db/repos/garages';
import { saveEntityPinD1 } from '../db/writePort/pinRepo';
import { mintSessionToken } from '../sessionTokens';
import { hashSessionId } from '../auth/sessionMarkers';

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);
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

async function seedD1Pins(db: NonNullable<D1BackendTestState['db']>) {
  await db.prepare('INSERT INTO delegates (id, name, phone, status, updatedAt) VALUES (?, ?, ?, ?, ?)')
    .bind('del-1', 'مندوب تسعة', '+201000000001', 'active', Date.now()).run();
  await saveEntityPinD1(db, 'admin_settings', 'auth_pin', ADMIN_PIN);
  await saveEntityPinD1(db, 'delegates', 'del-1', DELEGATE_PIN);
}

async function seedD1GarageWithPin(
  db: NonNullable<D1BackendTestState['db']>,
  id: string,
  status: string,
  pin: string,
  isDeleting = 0,
  fastHash = true
) {
  await insertGarage(db, { id, name: `Garage ${id}`, status, createdAt: Date.now(), updatedAt: Date.now() });
  if (isDeleting) await db.prepare('UPDATE garages SET isDeleting = ? WHERE id = ?').bind(isDeleting, id).run();
  await saveEntityPinD1(db, 'garages', id, pin, fastHash ? WORKER_TEST_SESSION_TOKEN_SECRET : null);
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

describe('Phase 3 PR 7 — session lifecycle (D1-only after batch 9)', () => {
  beforeEach(() => {
    d1State.db = null;
  });

  it('claims a delegate session via PIN login and the session resolves on authed routes', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    const login = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'login-sess-1', pin: DELEGATE_PIN
    });
    expect(login.success).toBe(true);
    expect(login.role).toBe('delegate');
    expect(login.accountId).toBe('del-1');
    expect(login.sessionClaimed).toBe(true);
    expect(typeof login.sessionToken).toBe('string');
    expect(normalizeAccount(login.account)).toEqual(normalizeAccount({ id: 'del-1', name: 'مندوب تسعة', phone: '+201000000001', status: 'active' }));

    const token = await mint({ uid: 'worker-uid', role: 'delegate', deviceId: 'login-sess-1' });
    const list = await fetchJson('GET', '/api/auth/sessions', token, undefined, 'login-sess-1');
    expect(list.success).toBe(true);
    expect(summaryCore(list.sessions)).toEqual([{ id: hashSessionId('login-sess-1'), isCurrent: true, isActive: true }]);
  });

  it('rejects an unknown PIN identically', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    const reject = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'login-sess-1', pin: '00000'
    });
    expect(reject).toEqual({ success: false, error: 'بيانات الدخول غير صحيحة' });
  });

  it('checks PIN availability and rotates the admin PIN identically', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: DELEGATE_PIN })).toEqual({ taken: true });
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: '99999' })).toEqual({ taken: false });
    expect(await fetchJson('POST', '/api/admin/update-pin', 'valid-admin-token', { currentPin: ADMIN_PIN, newPin: NEW_ADMIN_PIN })).toEqual({ success: true });
    expect(await fetchJson('POST', '/api/auth/verify-admin-pin', 'valid-admin-token', { pin: NEW_ADMIN_PIN })).toEqual({ valid: true });
    expect(await fetchJson('POST', '/api/auth/verify-admin-pin', 'valid-admin-token', { pin: ADMIN_PIN })).toEqual({ valid: false });
    // The admin_settings row exists as the auth_pin existence marker; the PIN
    // itself lives in private_pins. PR E (2026-12-12) dropped the legacy
    // pin columns from admin_settings.
    const settingsRow = await db.prepare("SELECT id FROM admin_settings WHERE id = 'auth_pin'").first();
    expect(settingsRow?.id).toBe('auth_pin');
  });

  it('answers PIN availability from D1 (the only backend)', async () => {
    // 2026-12-08 prod incident regression: the check-pin-availability route
    // read a non-D1 backend unconditionally, so every admin garage creation
    // died with SERVER_ERROR before the create request fired. Here pins are
    // seeded selectively, so only the active backend's answer can pass.
    const db = createTestD1();
    await seedD1Pins(db);
    await db.prepare('INSERT INTO delegates (id, name, phone, status, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .bind('del-d1-only', 'مندوب ديوان', '+201000000010', 'active', Date.now()).run();
    await saveEntityPinD1(db, 'delegates', 'del-d1-only', '88888');
    d1State.db = db;

    // Not seeded in D1 — the route must not see it.
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: '77777' })).toEqual({ taken: false });
    // Seeded in D1 — the route must see it.
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: '88888' })).toEqual({ taken: true });
    // Shared seed still resolves on the active backend.
    expect(await fetchJson('POST', '/api/auth/check-pin-availability', 'valid-admin-token', { pin: DELEGATE_PIN })).toEqual({ taken: true });
  });

  it('claims the admin session (with and without PIN) and lists admin devices identically', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-9', pin: ADMIN_PIN
    })).toEqual({ success: true, sessionClaimed: true });
    expect(await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-9'
    })).toEqual({ success: true, sessionClaimed: true });
    const token = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'admin-dev-9' });
    const list = await fetchJson('GET', '/api/auth/sessions', token, undefined, 'admin-dev-9');
    expect(list.success).toBe(true);
    expect(summaryCore(list.sessions)).toEqual([
      { id: hashSessionId('test-active-admin'), isCurrent: false, isActive: true },
      { id: hashSessionId('admin-dev-9'), isCurrent: true, isActive: true }
    ]);
  });

  it('revokes another device by hashed key and keeps the caller signed in', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', { uid: 'admin-uid', sessionId: 'admin-dev-5', pin: ADMIN_PIN });
    const targetKey = hashSessionId('admin-dev-5');
    expect(await fetchJson('DELETE', `/api/auth/sessions/${targetKey}`, 'valid-admin-token')).toEqual({ success: true, revokedSession: targetKey, wasCurrent: false });
    const ghostToken = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'admin-dev-5' });
    const ghost = await fetchJson('GET', '/api/auth/sessions', ghostToken, undefined, 'admin-dev-5');
    expect(ghost.success).toBe(false);
    expect(ghost.error).toBe('SESSION_REVOKED');
    const currentToken = await mint({ uid: 'admin-uid', role: 'admin', deviceId: 'test-active-admin' });
    const after = await fetchJson('GET', '/api/auth/sessions', currentToken, undefined, 'test-active-admin');
    expect(summaryCore(after.sessions)).toEqual([
      { id: hashSessionId('test-active-admin'), isCurrent: true, isActive: true },
      { id: hashSessionId('admin-dev-5'), isCurrent: false, isActive: false }
    ]);
  });

  it('heartbeats validate-or-refresh and expires a stale session identically', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'test-active-delegate', role: 'delegate'
    })).toEqual({ success: true, valid: true });
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'nope', role: 'delegate'
    })).toEqual({ success: false, valid: false, error: 'SESSION_NOT_FOUND' });

    const staleMs = Date.now() - 25 * 60 * 60 * 1000;
    await upsertSession(db, {
      role: 'delegate', uid: 'stale-uid-1', sessionId: 'stale-sess', entityId: 'del-1',
      isActive: true, lastActive: staleMs, updatedAt: staleMs
    });
    const staleToken = await mint({ uid: 'stale-uid-1', role: 'delegate', deviceId: 'stale-sess' });
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', staleToken, {
      uid: 'stale-uid-1', sessionId: 'stale-sess', role: 'delegate'
    })).toEqual({ success: false, valid: false, error: 'SESSION_EXPIRED' });
    const staleRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'stale-uid-1' AND sessionId = 'stale-sess'").first();
    expect(Number(staleRow?.isActive)).toBe(0);
  });

  it('releases sessions: self-release, unauthorized cross-uid, and admin-authorized kick', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    expect(await fetchJson('POST', '/api/auth/release-session', 'valid-delegate-token', {
      uid: 'delegate-uid', sessionId: 'test-active-delegate', role: 'delegate'
    })).toEqual({ success: true });
    const selfRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'delegate-uid' AND sessionId = 'test-active-delegate'").first();
    expect(Number(selfRow?.isActive)).toBe(0);
    const forbidden = await fetchJson('POST', '/api/auth/release-session', 'valid-garage-token-g1', {
      uid: 'delegate-uid', sessionId: 'del-sess-2', role: 'delegate'
    });
    expect(forbidden.success).toBe(false);
    expect(forbidden.error).toBe('FORBIDDEN: Unauthorized session release');
    await upsertSession(db, {
      role: 'delegate', uid: 'delegate-uid', sessionId: 'del-sess-2', entityId: 'del-1',
      isActive: true, lastActive: Date.now(), updatedAt: Date.now()
    });
    expect(await fetchJson('POST', '/api/auth/release-session', 'valid-admin-token', {
      uid: 'delegate-uid', sessionId: 'del-sess-2', role: 'delegate'
    })).toEqual({ success: true });
    const kickedRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'delegate-uid' AND sessionId = 'del-sess-2'").first();
    expect(Number(kickedRow?.isActive)).toBe(0);
  });

  it('releases the admin session and sweeps all sessions fleet-wide (invalidate-all)', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    d1State.db = db;
    await fetchJson('POST', '/api/auth/claim-admin-session', 'valid-admin-token', { uid: 'admin-uid', sessionId: 'admin-dev-8', pin: ADMIN_PIN });
    expect(await fetchJson('POST', '/api/auth/release-admin-session', 'valid-admin-token', {
      uid: 'admin-uid', sessionId: 'admin-dev-8'
    })).toEqual({ success: true });
    const releasedRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'admin-dev-8'").first();
    expect(Number(releasedRow?.isActive)).toBe(0);

    await upsertSession(db, { role: 'admin', uid: 'legacy-1', sessionId: 'ls1', isActive: true, lastActive: Date.now(), updatedAt: Date.now() });
    await upsertSession(db, { role: 'delegate', uid: 'legacy-2', sessionId: 'ls2', isActive: true, lastActive: Date.now(), updatedAt: Date.now() });
    const activeBefore = await db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE isActive = 1').first();
    const sweep = await fetchJson('POST', '/api/auth/invalidate-all-sessions', 'valid-admin-token');
    expect(sweep).toEqual({ success: true, invalidatedSessions: Number(activeBefore?.c) });
    const activeAfter = await db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE isActive = 1').first();
    expect(Number(activeAfter?.c)).toBe(0);
    const activeIndex = await db.prepare('SELECT COUNT(*) AS c FROM session_index WHERE isActive = 1').first();
    expect(Number(activeIndex?.c)).toBe(0);
  });

  it('revokes every session of a deleted account on heartbeat', async () => {
    const db = createTestD1();
    d1State.db = db;
    await upsertSession(db, {
      role: 'delegate', uid: 'ghost-uid', sessionId: 'ghost-sess', entityId: 'ghost-del',
      isActive: true, lastActive: Date.now(), updatedAt: Date.now()
    });
    const token = await mint({ uid: 'ghost-uid', role: 'delegate', deviceId: 'ghost-sess' });
    expect(await fetchJson('POST', '/api/auth/validate-or-refresh-session', token, {
      uid: 'ghost-uid', sessionId: 'ghost-sess', role: 'delegate'
    })).toEqual({ success: false, valid: false, error: 'SESSION_REVOKED' });
    const ghostRow = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'ghost-uid' AND sessionId = 'ghost-sess'").first();
    expect(Number(ghostRow?.isActive)).toBe(0);
  });

  it.each(['pending', 'rejected'])('rejects %s garage PIN login without claiming a session', async (status) => {
    const db = createTestD1();
    await seedD1GarageWithPin(db, `garage-${status}`, status, '11111');
    d1State.db = db;

    const login = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: `login-${status}`, pin: '11111'
    });

    expect(login).toEqual({ success: false, error: 'بيانات الدخول غير صحيحة' });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).toMatchObject({ n: 0 });
  });

  it('rejects PIN login while garage deletion is in progress', async () => {
    const db = createTestD1();
    await seedD1GarageWithPin(db, 'garage-deleting', 'approved', '22222', 1, false);
    d1State.db = db;

    const login = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'login-deleting', pin: '22222'
    });

    expect(login).toEqual({ success: false, error: 'بيانات الدخول غير صحيحة' });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).toMatchObject({ n: 0 });
  });

  it('revokes an existing garage session on D1 resolution when the garage becomes pending', async () => {
    const db = createTestD1();
    await seedD1GarageWithPin(db, 'garage-status', 'approved', '33333');
    d1State.db = db;
    const login = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: 'garage-status-session', pin: '33333'
    });
    expect(login.success).toBe(true);

    await db.prepare("UPDATE garages SET status = 'pending' WHERE id = ?").bind('garage-status').run();
    const response = await fetchJson(
      'GET', '/api/garages/garage-status', login.sessionToken, undefined, 'garage-status-session'
    );

    expect(response).toMatchObject({ success: false, error: 'SESSION_REVOKED' });
  });

  it.each(['isLocked', 'isSuspended'] as const)('rejects PIN login when garage %s is set', async (field) => {
    const db = createTestD1();
    const garageId = `garage-${field}`;
    await seedD1GarageWithPin(db, garageId, 'approved', '44444');
    await db.prepare(`UPDATE garages SET ${field} = 1 WHERE id = ?`).bind(garageId).run();
    d1State.db = db;

    const login = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId: `login-${field}`, pin: '44444'
    });

    expect(login).toEqual({ success: false, error: 'بيانات الدخول غير صحيحة' });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).toMatchObject({ n: 0 });
  });

  it.each(['isLocked', 'isSuspended'] as const)('revokes an existing garage session when %s is set', async (field) => {
    const db = createTestD1();
    const garageId = `garage-${field}`;
    const sessionId = `session-${field}`;
    await seedD1GarageWithPin(db, garageId, 'approved', '55555');
    d1State.db = db;
    const login = await fetchJson('POST', '/api/auth/verify-pin', 'worker-token', {
      uid: 'worker-uid', sessionId, pin: '55555'
    });
    expect(login.success).toBe(true);

    await db.prepare(`UPDATE garages SET ${field} = 1 WHERE id = ?`).bind(garageId).run();
    const response = await fetchJson('GET', `/api/garages/${garageId}`, login.sessionToken, undefined, sessionId);

    expect(response).toMatchObject({ success: false, error: 'SESSION_REVOKED' });
  });

  it('rejects cross-UID release from a non-admin principal with a sibling admin session', async () => {
    const db = createTestD1();
    await seedD1Pins(db);
    const now = Date.now();
    await insertGarage(db, { id: 'garage-mixed', name: 'Mixed', status: 'approved', createdAt: now, updatedAt: now });
    await upsertSession(db, {
      role: 'garage', uid: 'mixed-uid', sessionId: 'garage-session', entityId: 'garage-mixed', garageId: 'garage-mixed',
      isActive: true, lastActive: now, updatedAt: now
    });
    await upsertSession(db, {
      role: 'admin', uid: 'mixed-uid', sessionId: 'admin-session', entityId: 'auth_pin',
      isActive: true, lastActive: now, updatedAt: now
    });
    await upsertSession(db, {
      role: 'delegate', uid: 'delegate-uid', sessionId: 'delegate-session', entityId: 'del-1',
      isActive: true, lastActive: now, updatedAt: now
    });
    d1State.db = db;
    const token = await mint({ uid: 'mixed-uid', role: 'garage', garageId: 'garage-mixed', deviceId: 'garage-session' });

    const response = await fetchJson('POST', '/api/auth/release-session', token, {
      uid: 'delegate-uid', sessionId: 'delegate-session', role: 'delegate'
    }, 'garage-session');

    expect(response).toMatchObject({ success: false, error: 'FORBIDDEN: Unauthorized session release' });
    const target = await db.prepare("SELECT isActive FROM sessions WHERE uid = 'delegate-uid' AND sessionId = 'delegate-session'").first();
    expect(Number(target?.isActive)).toBe(1);
  });
});
