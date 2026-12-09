import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashSessionId } from '../../server/auth/sessionMarkers';
import { PinRateLimiterDurableObject, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders, WORKER_TEST_SESSION_TOKEN_SECRET } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { upsertSession, upsertSessionIndex } from '../../server/db/repos/sessions';
import { insertGarage } from '../../server/db/repos/garages';
import { saveEntityPinD1 } from '../../server/db/writePort/pinRepo';
import { mintSessionToken } from '../../server/sessionTokens';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { api } from '../../server/api';
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const authHeaders = (sessionId = 'session-a') => ({
  authorization: 'Bearer valid-admin-token',
  'x-session-id': sessionId,
  'content-type': 'application/json'
});

// Minimal in-memory rate-limiter binding (verify-pin fails closed without
// one). Same shape as the harness in workerPinRateLimiter.test.ts.
class MemoryStorage {
  private readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> { return this.values.get(key) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.values.set(key, value); }
  async delete(key: string): Promise<boolean> { return this.values.delete(key); }
}

class MemoryNamespace implements PinRateLimiterNamespace {
  private readonly records = new Map<string, MemoryStorage>();
  clear(): void { this.records.clear(); }
  idFromName(name: string): string { return name; }
  get(id: string) {
    let storage = this.records.get(id);
    if (!storage) {
      storage = new MemoryStorage();
      this.records.set(id, storage);
    }
    const object = new PinRateLimiterDurableObject({ storage });
    return { fetch: (input: RequestInfo | URL, init?: RequestInit) => object.fetch(new Request(input, init)) };
  }
}

const workerEnv = { SESSION_TOKEN_SECRET: WORKER_TEST_SESSION_TOKEN_SECRET };

async function request(path: string, init: RequestInit = {}, env: Record<string, unknown> = workerEnv) {
  return api.fetch(new Request(`http://localhost${path}`, { ...init, headers: { ...authHeaders(), ...(init.headers || {}) } }), env);
}

async function armD1() {
  const db = createTestD1();
  d1State.db = db;
  return db;
}

const ENTITY_COLLECTION: Record<string, string> = {
  admin: 'admin_settings',
  delegate: 'delegates',
  garage: 'garages'
};

async function seedD1Session(
  db: NonNullable<D1BackendTestState['db']>,
  opts: { uid: string; sessionId: string; role: 'admin' | 'delegate' | 'garage'; entityId: string; isActive?: boolean; lastActive?: number }
) {
  const isActive = opts.isActive ?? true;
  const lastActive = opts.lastActive ?? Date.now();
  await upsertSession(db, {
    role: opts.role, uid: opts.uid, sessionId: opts.sessionId, entityId: opts.entityId,
    isActive, lastActive, updatedAt: lastActive
  });
  await upsertSessionIndex(db, {
    id: hashSessionId(`${opts.uid}:${opts.sessionId}`),
    uid: opts.uid,
    sessionHash: hashSessionId(opts.sessionId),
    role: opts.role,
    entityCollection: ENTITY_COLLECTION[opts.role],
    entityId: opts.entityId,
    isActive,
    lastActive,
    updatedAt: lastActive
  });
}

async function seedAdminEntity(db: NonNullable<D1BackendTestState['db']>) {
  await db.prepare(
    "INSERT OR IGNORE INTO admin_settings (id, isActive, updatedAt) VALUES ('auth_pin', 1, ?)"
  ).bind(Date.now()).run();
}

async function countRows(db: NonNullable<D1BackendTestState['db']>, sql: string, ...params: unknown[]) {
  const row = await db.prepare(sql).bind(...params).first() as any;
  return Number(row?.n ?? 0);
}

describe('Worker session lifecycle routes', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('lists active sessions with hashed IDs only', async () => {
    const db = await armD1();
    await seedAdminEntity(db);
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' });
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-b', role: 'admin', entityId: 'auth_pin' });

    const response = await request('/api/auth/sessions');
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.success).toBe(true);
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions.map((session: any) => session.id)).toEqual(expect.arrayContaining([hashSessionId('session-a'), hashSessionId('session-b')]));
    expect(body.sessions.find((session: any) => session.id === hashSessionId('session-a'))?.isCurrent).toBe(true);
    expect(body.sessions.find((session: any) => session.id === hashSessionId('session-b'))?.isCurrent).toBe(false);
    expect(JSON.stringify(body)).not.toContain('session-a');
    expect(JSON.stringify(body)).not.toContain('session-b');
  });

  it('revokes one own device and leaves every marker doc untouched', async () => {
    // C2-b: the kick deactivates the device row only. The entity row is
    // never written by the kick — its seeded fields stay identical.
    const db = await armD1();
    await seedAdminEntity(db);
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' });
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-b', role: 'admin', entityId: 'auth_pin' });
    const entityBefore = JSON.stringify(await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first());

    const sessionKey = hashSessionId('session-b');
    const response = await request(`/api/auth/sessions/${sessionKey}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, revokedSession: sessionKey, wasCurrent: false });
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'session-b'").first() as any)?.isActive)).toBe(0);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'session-b' AND isActive = 1")).toBe(0);
    expect(JSON.stringify(await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first())).toBe(entityBefore);
  });

  it('releasing a device leaves the legacy root doc byte-for-byte untouched', async () => {
    // Root session docs are retired (#937): the release deactivates the
    // device row + index entry only. The entity row must stay untouched.
    const db = await armD1();
    await seedAdminEntity(db);
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' });
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-b', role: 'admin', entityId: 'auth_pin' });
    const entityBefore = JSON.stringify(await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first());

    const response = await request('/api/auth/release-session', {
      method: 'POST',
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'session-a'").first() as any)?.isActive)).toBe(0);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'session-b'").first() as any)?.isActive)).toBe(1);
    expect(JSON.stringify(await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first())).toBe(entityBefore);
  });

  it('releasing the last live device leaves the legacy root doc untouched', async () => {
    // Self-release of the only live device: only the device row + index
    // entry are deactivated. The entity row stays untouched.
    const db = await armD1();
    await seedAdminEntity(db);
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'device-only', role: 'admin', entityId: 'auth_pin' });
    const entityBefore = JSON.stringify(await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first());

    const response = await request('/api/auth/release-session', {
      method: 'POST',
      headers: authHeaders('device-only'),
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'device-only', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'device-only'").first() as any)?.isActive)).toBe(0);
    expect(JSON.stringify(await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first())).toBe(entityBefore);
  });

  it('releasing a non-pointer device leaves the root doc alone', async () => {
    // session-b is live but is NOT the current pointer (session-a is).
    // Releasing it must not touch session-a at all.
    const db = await armD1();
    await seedAdminEntity(db);
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' });
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-b', role: 'admin', entityId: 'auth_pin' });

    const response = await request('/api/auth/release-session', {
      method: 'POST',
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'session-b', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'session-b'").first() as any)?.isActive)).toBe(0);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'session-a'").first() as any)?.isActive)).toBe(1);
  });

  it('releases the caller session and denies a stale session afterward', async () => {
    const db = await armD1();
    await seedAdminEntity(db);
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' });

    const response = await request('/api/auth/release-session', {
      method: 'POST',
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'session-a'").first() as any)?.isActive)).toBe(0);

    const stale = await request('/api/auth/sessions', { headers: authHeaders('session-a') });
    expect(stale.status).toBe(401);
  });

  it('rejects releasing another user session for a non-admin token', async () => {
    await armD1();
    const response = await api.fetch(new Request('http://localhost/api/auth/release-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'content-type': 'application/json' },
      body: JSON.stringify({ uid: 'another-user', sessionId: 'session-a', role: 'garage', entityId: 'garage-a' })
    }), workerEnv);
    expect(response.status).toBe(403);
  });

  it('refreshes a valid garage device session without removing another active device', async () => {
    const db = await armD1();
    const now = Date.now();
    await insertGarage(db, { id: 'garage-a', name: 'Garage A', status: 'active', createdAt: now, updatedAt: now });
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a', lastActive: now });
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'device-b', role: 'garage', entityId: 'garage-a', lastActive: now });
    const entityBefore = JSON.stringify(await db.prepare("SELECT * FROM garages WHERE id = 'garage-a'").first());

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'garage-uid-garage-a' AND sessionId = 'device-a'").first() as any)?.isActive)).toBe(1);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'garage-uid-garage-a' AND sessionId = 'device-b'").first() as any)?.isActive)).toBe(1);
    expect(JSON.stringify(await db.prepare("SELECT * FROM garages WHERE id = 'garage-a'").first())).toBe(entityBefore);
  });

  it('does not create a root session doc when heartbeating a device-doc-only session', async () => {
    // PR E: the heartbeat refreshes the existing device row only — it must
    // not create any additional session rows for the uid.
    const db = await armD1();
    await insertGarage(db, { id: 'garage-a', name: 'Garage A', status: 'active', createdAt: Date.now(), updatedAt: Date.now() });
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' });

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM sessions WHERE uid = 'garage-uid-garage-a'")).toBe(1);
  });

  it('does not resurrect an inactive root session doc during heartbeat', async () => {
    // PR E: an inactive session row (released/cleaned-up bookkeeping) must
    // not be flipped back on by a heartbeat of another device.
    const db = await armD1();
    await insertGarage(db, { id: 'garage-a', name: 'Garage A', status: 'active', createdAt: Date.now(), updatedAt: Date.now() });
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' });
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'root-marker', role: 'garage', entityId: 'garage-a', isActive: false });

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'garage-uid-garage-a' AND sessionId = 'root-marker'").first() as any)?.isActive)).toBe(0);
  });

  it('expires an inactive garage device session and deactivates only the device doc', async () => {
    const db = await armD1();
    await insertGarage(db, { id: 'garage-a', name: 'Garage A', status: 'active', createdAt: Date.now(), updatedAt: Date.now() });
    const expired = Date.now() - 25 * 60 * 60 * 1000;
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a', lastActive: expired });
    const entityBefore = JSON.stringify(await db.prepare("SELECT * FROM garages WHERE id = 'garage-a'").first());

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: false, valid: false, error: 'SESSION_EXPIRED' });
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'garage-uid-garage-a' AND sessionId = 'device-a'").first() as any)?.isActive)).toBe(0);
    expect(JSON.stringify(await db.prepare("SELECT * FROM garages WHERE id = 'garage-a'").first())).toBe(entityBefore);
  });

  it('keeps a live device valid even when the entity marker no longer lists it', async () => {
    // 2026-11-13 incident: the entity row's activeSessionIds marker has
    // several non-transactional writers, so a lost update must not revoke a
    // device whose own session row is still active. The device row is the
    // auth record; the entity marker is advisory bookkeeping.
    const db = await armD1();
    const now = Date.now();
    await insertGarage(db, { id: 'garage-a', name: 'Garage A', status: 'active', createdAt: now, updatedAt: now });
    await db.prepare('UPDATE garages SET activeSessionIdsJson = ? WHERE id = ?').bind(JSON.stringify(['device-b']), 'garage-a').run();
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a', lastActive: now });

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    // The blameless device row must NOT be deactivated by validation.
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'garage-uid-garage-a' AND sessionId = 'device-a'").first() as any)?.isActive)).toBe(1);
  });

  it('invalidates root and device sessions across roles and leaves entity docs alone', async () => {
    const db = await armD1();
    const now = Date.now();
    await seedAdminEntity(db);
    await insertGarage(db, { id: 'garage-a', name: 'Garage A', status: 'active', createdAt: now, updatedAt: now });
    await db.prepare('INSERT INTO delegates (id, name, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
      .bind('delegate-a', 'Delegate', 'active', now, now).run();

    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' });
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-b', role: 'admin', entityId: 'auth_pin' });
    await seedD1Session(db, { uid: 'delegate-uid', sessionId: 'delegate-device-a', role: 'delegate', entityId: 'delegate-a' });
    await seedD1Session(db, { uid: 'delegate-uid', sessionId: 'delegate-device-old', role: 'delegate', entityId: 'delegate-a', isActive: false });
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'garage-device-a', role: 'garage', entityId: 'garage-a' });

    const entitySnapshotBefore = JSON.stringify([
      await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first(),
      await db.prepare("SELECT * FROM delegates WHERE id = 'delegate-a'").first(),
      await db.prepare("SELECT * FROM garages WHERE id = 'garage-a'").first()
    ]);

    const response = await request('/api/auth/invalidate-all-sessions', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, invalidatedSessions: 4 });

    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM sessions WHERE isActive = 1')).toBe(0);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM session_index WHERE isActive = 1')).toBe(0);
    // C2-b: entity rows are never written by session lifecycle routes —
    // the seeded marker residue (and the business fields) stay untouched.
    const entitySnapshotAfter = JSON.stringify([
      await db.prepare("SELECT * FROM admin_settings WHERE id = 'auth_pin'").first(),
      await db.prepare("SELECT * FROM delegates WHERE id = 'delegate-a'").first(),
      await db.prepare("SELECT * FROM garages WHERE id = 'garage-a'").first()
    ]);
    expect(entitySnapshotAfter).toBe(entitySnapshotBefore);

    const staleAdmin = await request('/api/auth/sessions', { headers: authHeaders('session-a') });
    expect(staleAdmin.status).toBe(401);
  });

  it('denies a valid non-Admin caller and invalid credentials without invalidating sessions', async () => {
    const db = await armD1();
    const now = Date.now();
    await insertGarage(db, { id: 'garage-a', name: 'Garage A', status: 'active', createdAt: now, updatedAt: now });
    await seedD1Session(db, { uid: 'garage-uid-garage-a', sessionId: 'garage-device', role: 'garage', entityId: 'garage-a' });
    const sessionsBefore = JSON.stringify((await db.prepare('SELECT * FROM sessions').all()).results);

    const nonAdmin = await request('/api/auth/invalidate-all-sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'garage-device' }
    });
    expect(nonAdmin.status).toBe(403);
    expect(await nonAdmin.json()).toMatchObject({ success: false, error: 'FORBIDDEN: Admin role required', code: 'FORBIDDEN', statusCode: 403 });
    expect(JSON.stringify((await db.prepare('SELECT * FROM sessions').all()).results)).toBe(sessionsBefore);

    const foreignToken = await mintSessionToken(
      { uid: 'garage-uid-garage-a', role: 'garage', garageId: 'garage-a', deviceId: 'garage-device' },
      'foreign-secret-0123456789abcdef-0123456789abcdef'
    );
    const unauthenticated = await request('/api/auth/invalidate-all-sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${foreignToken}` }
    });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ success: false, error: 'INVALID_TOKEN' });
    expect(JSON.stringify((await db.prepare('SELECT * FROM sessions').all()).results)).toBe(sessionsBefore);
  });

  it('paginates through >450 sessions without OOM (audit N12)', async () => {
    // Audit N12 (Phase 4, 2026-11-06): the sweep must handle more sessions
    // than one page size without OOM or an infinite loop. Seed 500 garage
    // sessions (more than one 450-doc page) and verify all are invalidated.
    const db = await armD1();
    await seedAdminEntity(db);
    await seedD1Session(db, { uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' });
    const SESSION_COUNT = 500; // > 450 page size
    for (let i = 0; i < SESSION_COUNT; i++) {
      await seedD1Session(db, {
        uid: `garage-uid-pag-${i}`, sessionId: `device-pag-${i}`, role: 'garage', entityId: `garage-pag-${i}`
      });
    }

    const response = await request('/api/auth/invalidate-all-sessions', { method: 'POST' });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.success).toBe(true);
    // At least 500 garage sessions (+ the admin caller session) invalidated.
    expect(body.invalidatedSessions).toBeGreaterThanOrEqual(500);

    // Verify a sample of sessions across the pagination boundary (first,
    // middle, last) are all invalidated.
    for (const i of [0, 250, 499]) {
      expect(Number((await db.prepare('SELECT isActive FROM sessions WHERE uid = ? AND sessionId = ?')
        .bind(`garage-uid-pag-${i}`, `device-pag-${i}`).first() as any)?.isActive)).toBe(0);
    }
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM sessions WHERE isActive = 1')).toBe(0);
  });

  it('two logins with the same PIN both stay live — login claims nothing', async () => {
    // C2/C3 (owner decision 2026-11-29: the same PIN may be active on 2
    // phones). The second login must not deactivate the first device's
    // session, must not evict anything, and must not write the entity row
    // at all — no currentSessionId, no activeSessionIds, no lastActive.
    const db = await armD1();
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678');
    const login = (sessionId: string) => api.fetch(new Request('http://localhost/api/auth/verify-pin', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '12345678', sessionId })
    }), { PIN_RATE_LIMITER: new MemoryNamespace() });

    const first = await login('phone-a-device');
    const second = await login('phone-b-device');
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });

    // Both device rows are active — the second login never touched the first.
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'phone-a-device'").first() as any)?.isActive)).toBe(1);
    expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'phone-b-device'").first() as any)?.isActive)).toBe(1);

    // The entity row is untouched by login: no currentSessionId, no
    // activeSessionIds, no lastActive.
    const settingsRow = await db.prepare("SELECT currentSessionId, activeSessionIdsJson FROM admin_settings WHERE id = 'auth_pin'").first() as any;
    expect(settingsRow?.currentSessionId ?? null).toBeNull();
    expect(settingsRow?.activeSessionIdsJson ?? null).toBeNull();

    // The first device's heartbeat still passes after the second login.
    const heartbeat = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: authHeaders('phone-a-device'),
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'phone-a-device', role: 'admin', entityId: 'auth_pin' })
    });
    expect(heartbeat.status).toBe(200);
    expect(await heartbeat.json()).toMatchObject({ success: true, valid: true });
  });
});
