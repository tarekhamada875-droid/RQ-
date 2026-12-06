import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashSessionId } from '../../server/auth/sessionMarkers';
import { PinRateLimiterDurableObject, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { hashPinWithUniqueSalt } from '../../server/pinCrypto';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders, WORKER_TEST_SESSION_TOKEN_SECRET } from '../../server/workerTestFirestore';
import { mintSessionToken } from '../../server/sessionTokens';

const mockDb = new MockFirestore();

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
installDefaultWorkerTestSessionHeaders(api, mockDb);

const authHeaders = (sessionId = 'session-a') => ({
  authorization: 'Bearer valid-admin-token',
  'x-session-id': sessionId,
  'content-type': 'application/json'
});

async function request(path: string, init: RequestInit = {}, env: Record<string, unknown> = {}) {
  return api.fetch(new Request(`http://localhost${path}`, { ...init, headers: { ...authHeaders(), ...(init.headers || {}) } }), env);
}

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

describe('Worker session lifecycle routes', () => {
  beforeEach(() => {
    mockDb.clear();
    mockDb.seed('admin_sessions/admin-uid', {
      uid: 'admin-uid',
      role: 'admin',
      entityId: 'auth_pin',
      sessionId: 'session-a',
      currentSessionId: 'session-a',
      activeSessionIds: ['session-a', 'session-b'],
      isActive: true,
      lastActive: new Date()
    });
    mockDb.seed('admin_sessions/admin-uid/sessions/session-a', {
      uid: 'admin-uid', role: 'admin', entityId: 'auth_pin', sessionId: 'session-a', isActive: true, createdAt: new Date(), lastActive: new Date()
    });
    mockDb.seed('admin_sessions/admin-uid/sessions/session-b', {
      uid: 'admin-uid', role: 'admin', entityId: 'auth_pin', sessionId: 'session-b', isActive: true, createdAt: new Date(), lastActive: new Date()
    });
    mockDb.seed('admin_settings/auth_pin', { currentSessionId: 'session-a', activeSessionIds: ['session-a', 'session-b'] });
  });

  it('lists active sessions with hashed IDs only', async () => {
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
    // C2-b: the kick deactivates the device doc only. The root doc and the
    // entity doc are never written by the kick — seeded marker residue stays
    // byte-for-byte identical (it is never refreshed again).
    const sessionKey = hashSessionId('session-b');
    const response = await request(`/api/auth/sessions/${sessionKey}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, revokedSession: sessionKey, wasCurrent: false });
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/session-b')?.isActive).toBe(false);
    expect(mockDb.records.get('admin_sessions/admin-uid')?.activeSessionIds).toEqual(['session-a', 'session-b']);
    expect(mockDb.records.get('admin_settings/auth_pin')).toEqual({ currentSessionId: 'session-a', activeSessionIds: ['session-a', 'session-b'] });
  });

  it('releasing a device leaves the legacy root doc byte-for-byte untouched', async () => {
    // Root session docs are retired (#937): the release deactivates the
    // device doc + index entry only. The seeded root residue (its only
    // reader was the rules freshness gate, dead since #934) must stay
    // byte-for-byte identical — no pointer handoff, no marker rewrites.
    const before = structuredClone(mockDb.records.get('admin_sessions/admin-uid'));
    const response = await request('/api/auth/release-session', {
      method: 'POST',
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/session-a')?.isActive).toBe(false);
    expect(mockDb.records.get('admin_sessions/admin-uid')).toEqual(before);
    expect(mockDb.records.get('admin_settings/auth_pin')).toEqual({ currentSessionId: 'session-a', activeSessionIds: ['session-a', 'session-b'] });
  });

  it('releasing the last live device leaves the legacy root doc untouched', async () => {
    // Self-release of the only live device: only the device doc + index
    // entry are deactivated. The root doc is retired residue and must stay
    // byte-for-byte identical (its stale isActive flag is meaningless since
    // #934 denies all client access).
    mockDb.seed('admin_sessions/admin-uid', {
      uid: 'admin-uid', role: 'admin', entityId: 'auth_pin', sessionId: 'device-only', isActive: true, lastActive: new Date()
    });
    mockDb.seed('admin_sessions/admin-uid/sessions/device-only', {
      uid: 'admin-uid', role: 'admin', entityId: 'auth_pin', sessionId: 'device-only', isActive: true, lastActive: new Date()
    });
    mockDb.seed('admin_sessions/admin-uid/sessions/session-a', { sessionId: 'session-a', isActive: false, lastActive: new Date() });
    mockDb.seed('admin_sessions/admin-uid/sessions/session-b', { sessionId: 'session-b', isActive: false, lastActive: new Date() });
    const before = structuredClone(mockDb.records.get('admin_sessions/admin-uid'));

    const response = await request('/api/auth/release-session', {
      method: 'POST',
      headers: authHeaders('device-only'),
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'device-only', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/device-only')?.isActive).toBe(false);
    expect(mockDb.records.get('admin_sessions/admin-uid')).toEqual(before);
  });

  it('releasing a non-pointer device leaves the root doc alone', async () => {
    // session-b is live but is NOT the root pointer (session-a is). Releasing
    // it must not touch the root doc at all — no marker rewrites, no pointer
    // churn — and must not flip the rules' gate for the other device.
    const before = structuredClone(mockDb.records.get('admin_sessions/admin-uid'));
    const response = await request('/api/auth/release-session', {
      method: 'POST',
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'session-b', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/session-b')?.isActive).toBe(false);
    expect(mockDb.records.get('admin_sessions/admin-uid')).toEqual(before);
  });

  it('releases the caller session and denies a stale session afterward', async () => {
    const response = await request('/api/auth/release-session', {
      method: 'POST',
      body: JSON.stringify({ uid: 'admin-uid', sessionId: 'session-a', role: 'admin', entityId: 'auth_pin' })
    });
    expect(response.status).toBe(200);
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/session-a')?.isActive).toBe(false);

    const stale = await request('/api/auth/sessions', { headers: authHeaders('session-a') });
    expect(stale.status).toBe(401);
  });

  it('rejects releasing another user session for a non-admin token', async () => {
    const response = await api.fetch(new Request('http://localhost/api/auth/release-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'content-type': 'application/json' },
      body: JSON.stringify({ uid: 'another-user', sessionId: 'session-a', role: 'garage', entityId: 'garage-a' })
    }));
    expect(response.status).toBe(403);
  });

  it('refreshes a valid garage device session without removing another active device', async () => {
    const now = new Date();
    // Root session docs are retired (#937): the heartbeat refreshes the
    // device doc + session_index only. A stale legacy root residue must NOT
    // be revived or refreshed by the heartbeat.
    const staleRootLastActive = new Date(Date.now() - 2 * 60 * 60 * 1000);
    mockDb.seed('garage_sessions/garage-uid-garage-a', {
      uid: 'garage-uid-garage-a',
      role: 'garage',
      entityId: 'garage-a',
      sessionId: 'device-a',
      isActive: true,
      activeSessionIds: ['device-a', 'device-b'],
      lastActive: staleRootLastActive
    });
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/device-a', {
      uid: 'garage-uid-garage-a', sessionId: 'device-a', entityId: 'garage-a', isActive: true, lastActive: now
    });
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/device-b', {
      uid: 'garage-uid-garage-a', sessionId: 'device-b', entityId: 'garage-a', isActive: true, lastActive: now
    });
    mockDb.seed('garages/garage-a', { currentSessionId: 'device-a', activeSessionIds: ['device-a', 'device-b'], lastActive: now });

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    expect(mockDb.records.get('garage_sessions/garage-uid-garage-a/sessions/device-a')?.isActive).toBe(true);
    expect(mockDb.records.get('garage_sessions/garage-uid-garage-a/sessions/device-b')?.isActive).toBe(true);
    expect(mockDb.records.get('garages/garage-a')?.activeSessionIds).toEqual(['device-a', 'device-b']);
    // The legacy root residue is untouched: its lastActive stays stale, its
    // isActive flag stays as seeded — retired since #937.
    const rootAfter = mockDb.records.get('garage_sessions/garage-uid-garage-a');
    expect(rootAfter?.isActive).toBe(true);
    expect((rootAfter?.lastActive as Date).getTime()).toBe(staleRootLastActive.getTime());
    expect(rootAfter?.activeSessionIds).toEqual(['device-a', 'device-b']);
  });

  it('does not create a root session doc when heartbeating a device-doc-only session', async () => {
    // PR E: the heartbeat's root lastActive refresh is GUARDED — legacy
    // device-doc-only sessions (no root doc) must keep working and must not
    // gain a stub root doc (a stub with no isActive would never grant rule
    // access, it would only be junk data).
    const now = new Date();
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/device-a', {
      uid: 'garage-uid-garage-a', sessionId: 'device-a', entityId: 'garage-a', role: 'garage', isActive: true, lastActive: now
    });
    mockDb.seed('garages/garage-a', { activeSessionIds: ['device-a'] });

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    expect(mockDb.records.has('garage_sessions/garage-uid-garage-a')).toBe(false);
  });

  it('does not resurrect an inactive root session doc during heartbeat', async () => {
    // PR E: only lastActive is refreshed, and only when the root doc is
    // active — an inactive root (released/cleaned-up bookkeeping) must not
    // be flipped back on by a heartbeat, and must not be created.
    const now = new Date();
    mockDb.seed('garage_sessions/garage-uid-garage-a', {
      uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessionId: 'device-a', isActive: false, lastActive: now
    });
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/device-a', {
      uid: 'garage-uid-garage-a', sessionId: 'device-a', entityId: 'garage-a', role: 'garage', isActive: true, lastActive: now
    });
    mockDb.seed('garages/garage-a', { activeSessionIds: ['device-a'] });

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    expect(mockDb.records.get('garage_sessions/garage-uid-garage-a')?.isActive).toBe(false);
  });

  it('expires an inactive garage device session and deactivates only the device doc', async () => {
    const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
    mockDb.seed('garage_sessions/garage-uid-garage-a', {
      uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessionId: 'device-a', isActive: true, lastActive: expired
    });
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/device-a', { sessionId: 'device-a', isActive: true, lastActive: expired });
    const before = structuredClone(mockDb.records.get('garage_sessions/garage-uid-garage-a'));

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: false, valid: false, error: 'SESSION_EXPIRED' });
    expect(mockDb.records.get('garage_sessions/garage-uid-garage-a/sessions/device-a')?.isActive).toBe(false);
    expect(mockDb.records.get('garage_sessions/garage-uid-garage-a')).toEqual(before);
  });

  it('keeps a live device valid even when the entity marker no longer lists it', async () => {
    // 2026-11-13 incident: the entity doc's activeSessionIds array has several
    // non-transactional writers, so a lost update must not revoke a device
    // whose own session doc is still active. The device doc is the auth
    // record; the entity marker is advisory bookkeeping.
    const now = new Date();
    mockDb.seed('garage_sessions/garage-uid-garage-a', {
      uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessionId: 'device-a', isActive: true,
      activeSessionIds: ['device-a'], lastActive: now
    });
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/device-a', {
      uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessionId: 'device-a', isActive: true, lastActive: now
    });
    mockDb.seed('garages/garage-a', { currentSessionId: 'device-b', activeSessionIds: ['device-b'] });

    const response = await request('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'device-a' },
      body: JSON.stringify({ uid: 'garage-uid-garage-a', sessionId: 'device-a', role: 'garage', entityId: 'garage-a' })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, valid: true });
    // The blameless device doc must NOT be deactivated by validation.
    expect(mockDb.records.get('garage_sessions/garage-uid-garage-a/sessions/device-a')?.isActive).toBe(true);
  });

  it('invalidates root and device sessions across roles and leaves entity docs alone', async () => {
    mockDb.seed('delegate_sessions/delegate-uid', {
      uid: 'delegate-uid', role: 'delegate', entityId: 'delegate-a', sessionId: 'delegate-device-a',
      currentSessionId: 'delegate-device-a', activeSessionIds: ['delegate-device-a'], isActive: true, preservedRootField: 'delegate-root'
    });
    mockDb.seed('delegate_sessions/delegate-uid/sessions/delegate-device-a', {
      uid: 'delegate-uid', entityId: 'delegate-a', sessionId: 'delegate-device-a', isActive: true
    });
    mockDb.seed('delegate_sessions/delegate-uid/sessions/delegate-device-old', {
      uid: 'delegate-uid', entityId: 'delegate-a', sessionId: 'delegate-device-old', isActive: false
    });
    mockDb.seed('delegates/delegate-a', {
      name: 'Delegate', balance: 240, currentSessionId: 'delegate-device-a', activeSessionIds: ['delegate-device-a']
    });

    mockDb.seed('garage_sessions/garage-uid-garage-a', {
      uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessionId: 'garage-device-a',
      currentSessionId: 'garage-device-a', activeSessionIds: ['garage-device-a'], isActive: true
    });
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/garage-device-a', {
      uid: 'garage-uid-garage-a', entityId: 'garage-a', sessionId: 'garage-device-a', isActive: true
    });
    mockDb.seed('garages/garage-a', {
      name: 'Garage A', carsInside: 4, currentSessionId: 'garage-device-a', activeSessionIds: ['garage-device-a']
    });

    mockDb.seed('unrelated/audit_marker', { retained: true });

    const response = await request('/api/auth/invalidate-all-sessions', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, invalidatedSessions: 7 });

    for (const path of [
      'admin_sessions/admin-uid',
      'admin_sessions/admin-uid/sessions/session-a',
      'admin_sessions/admin-uid/sessions/session-b',
      'delegate_sessions/delegate-uid',
      'delegate_sessions/delegate-uid/sessions/delegate-device-a',
      'delegate_sessions/delegate-uid/sessions/delegate-device-old',
      'garage_sessions/garage-uid-garage-a',
      'garage_sessions/garage-uid-garage-a/sessions/garage-device-a'
    ]) {
      expect(mockDb.records.get(path)?.isActive).toBe(false);
      expect(mockDb.records.get(path)?.lastActive).toBeInstanceOf(Date);
    }
    // C2-b: entity docs are never written by session lifecycle routes — the
    // seeded marker residue (and the business fields) stay untouched.
    expect(mockDb.records.get('admin_settings/auth_pin')).toEqual({ currentSessionId: 'session-a', activeSessionIds: ['session-a', 'session-b'] });
    expect(mockDb.records.get('delegates/delegate-a')).toEqual({ name: 'Delegate', balance: 240, currentSessionId: 'delegate-device-a', activeSessionIds: ['delegate-device-a'] });
    expect(mockDb.records.get('garages/garage-a')).toEqual({ name: 'Garage A', carsInside: 4, currentSessionId: 'garage-device-a', activeSessionIds: ['garage-device-a'] });
    expect(mockDb.records.get('delegate_sessions/delegate-uid')?.preservedRootField).toBe('delegate-root');
    expect(mockDb.records.get('unrelated/audit_marker')).toEqual({ retained: true });

    const staleAdmin = await request('/api/auth/sessions', { headers: authHeaders('session-a') });
    expect(staleAdmin.status).toBe(401);
  });

  it('denies a valid non-Admin caller and invalid credentials without invalidating sessions', async () => {
    mockDb.seed('garage_sessions/garage-uid-garage-a', {
      uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessionId: 'garage-device', isActive: true,
      activeSessionIds: ['garage-device']
    });
    mockDb.seed('garage_sessions/garage-uid-garage-a/sessions/garage-device', {
      uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessionId: 'garage-device', isActive: true, lastActive: new Date()
    });
    mockDb.seed('garages/garage-a', { currentSessionId: 'garage-device', activeSessionIds: ['garage-device'] });
    const before = structuredClone([...mockDb.records.entries()]);

    const nonAdmin = await request('/api/auth/invalidate-all-sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer valid-garage-token-garage-a', 'x-session-id': 'garage-device' }
    });
    expect(nonAdmin.status).toBe(403);
    expect(await nonAdmin.json()).toMatchObject({ success: false, error: 'FORBIDDEN: Admin role required', code: 'FORBIDDEN', statusCode: 403 });
    expect([...mockDb.records.entries()]).toEqual(before);

    const foreignToken = await mintSessionToken(
      { uid: 'garage-uid-garage-a', role: 'garage', garageId: 'garage-a', deviceId: 'garage-device' },
      'foreign-secret-0123456789abcdef-0123456789abcdef'
    );
    const unauthenticated = await request('/api/auth/invalidate-all-sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${foreignToken}` }
    }, { SESSION_TOKEN_SECRET: WORKER_TEST_SESSION_TOKEN_SECRET });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ success: false, error: 'INVALID_TOKEN' });
    expect([...mockDb.records.entries()]).toEqual(before);
  });

  it('paginates through >450 sessions without OOM (audit N12)', async () => {
    // Audit N12 (Phase 4, 2026-11-06): the previous implementation fetched
    // ALL docs from 4 session collections with no limit. For 10k+ sessions,
    // this would OOM the Worker (128MB cap) or exceed the 1000-subrequest
    // cap on paid plan. The fix paginates in chunks of 450 using
    // orderBy('__name__') + startAfter cursor. This test seeds 500
    // garage_sessions (more than one page) + 500 device sessions and
    // verifies all are invalidated.
    const SESSION_COUNT = 500; // > 450 page size
    for (let i = 0; i < SESSION_COUNT; i++) {
      const uid = `garage-uid-pag-${i}`;
      const sessionId = `device-pag-${i}`;
      mockDb.seed(`garage_sessions/${uid}`, {
        uid, role: 'garage', entityId: `garage-pag-${i}`, sessionId,
        isActive: true, currentSessionId: sessionId, activeSessionIds: [sessionId]
      });
      mockDb.seed(`garage_sessions/${uid}/sessions/${sessionId}`, {
        uid, entityId: `garage-pag-${i}`, sessionId, isActive: true
      });
      mockDb.seed(`garages/garage-pag-${i}`, {
        currentSessionId: sessionId, activeSessionIds: [sessionId]
      });
    }

    const response = await request('/api/auth/invalidate-all-sessions', { method: 'POST' });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.success).toBe(true);
    // At least 500 root + 500 device sessions = 1000 invalidated.
    // (May be slightly more if the test middleware sets up admin session
    // docs as records.) The key assertion is that pagination worked
    // across the 450-doc boundary without OOM or infinite loop.
    expect(body.invalidatedSessions).toBeGreaterThanOrEqual(1000);

    // Verify a sample of sessions across the pagination boundary (first,
    // middle, last) are all invalidated.
    for (const i of [0, 250, 499]) {
      const uid = `garage-uid-pag-${i}`;
      const sessionId = `device-pag-${i}`;
      expect(mockDb.records.get(`garage_sessions/${uid}`)?.isActive).toBe(false);
      expect(mockDb.records.get(`garage_sessions/${uid}/sessions/${sessionId}`)?.isActive).toBe(false);
      // C2-b: entity docs are untouched by the invalidation sweep.
      expect(mockDb.records.get(`garages/garage-pag-${i}`)).toEqual({ currentSessionId: sessionId, activeSessionIds: [sessionId] });
    }
  });

  it('two logins with the same PIN both stay live — login claims nothing', async () => {
    // C2/C3 (owner decision 2026-11-29: the same PIN may be active on 2
    // phones). The second login must not deactivate the first device's
    // session, must not evict anything, and must not write the entity doc
    // at all — no currentSessionId, no activeSessionIds, no lastActive.
    mockDb.seed('private_pins/auth_pin', { pin: hashPinWithUniqueSalt('12345678') });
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

    // Both device docs are active — the second login never touched the first.
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/phone-a-device')?.isActive).toBe(true);
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/phone-b-device')?.isActive).toBe(true);

    // The entity doc is byte-for-byte untouched by login (the seeded markers
    // from beforeEach are still there verbatim — login no longer writes them).
    expect(mockDb.records.get('admin_settings/auth_pin')).toEqual({ currentSessionId: 'session-a', activeSessionIds: ['session-a', 'session-b'] });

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
