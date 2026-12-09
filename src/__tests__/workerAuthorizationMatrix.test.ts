import { describe, expect, it, beforeEach, vi } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders, mockAdminAuth } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { insertMaintainedSummary } from '../../server/db/repos/maintainedSummary';
import { upsertSession, upsertSessionIndex } from '../../server/db/repos/sessions';
import { hashSessionId } from '../../server/auth/sessionMarkers';
import { __resetAllAuthCachesForTests } from '../../server/authCache';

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

installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const tokens = {
  admin: 'valid-admin-token',
  delegate: 'valid-delegate-token',
  garage: 'valid-garage-token-garage-a',
  viewer: 'valid-viewer-token',
  worker: 'valid-worker-token'
} as const;

async function call(path: string, token: string, init: RequestInit = {}) {
  const providedHeaders = (init.headers || {}) as Record<string, string>;
  let defaultSessionHeader: Record<string, string> = {};
  if (
    !Object.keys(providedHeaders).some((key) => key.toLowerCase() === 'x-session-id') &&
    ['valid-admin-token', 'valid-delegate-token', 'valid-garage-token-garage-a'].includes(token)
  ) {
    const sessionId = `matrix-session-${token}`;
    const roleDetails = token === 'valid-admin-token'
      ? { uid: 'admin-uid', role: 'admin', entityId: 'auth_pin', sessions: 'admin_sessions', collection: 'admin_settings', documentId: 'auth_pin' }
      : token === 'valid-delegate-token'
        ? { uid: 'delegate-uid', role: 'delegate', entityId: 'delegate-a', sessions: 'delegate_sessions', collection: 'delegates', documentId: 'delegate-a' }
        : { uid: 'garage-uid-garage-a', role: 'garage', entityId: 'garage-a', sessions: 'garage_sessions', collection: 'garages', documentId: 'garage-a' };
    // Root session docs are retired (#937) — the device doc is the auth record.
    mockDb.seed(`${roleDetails.sessions}/${roleDetails.uid}/sessions/${sessionId}`, {
      uid: roleDetails.uid,
      role: roleDetails.role,
      entityId: roleDetails.entityId,
      sessionId,
      isActive: true,
      lastActive: new Date()
    });
    const entityPath = `${roleDetails.collection}/${roleDetails.documentId}`;
    const currentEntity = mockDb.records.get(entityPath) || {};
    mockDb.seed(entityPath, {
      ...currentEntity,
      activeSessionIds: [...new Set([...(currentEntity.activeSessionIds || []), sessionId])],
      currentSessionId: sessionId
    });
    if (d1State.db) {
      // Under the D1 backend the auth middleware resolves sessions from the
      // sessions/session_index tables — mirror the session fixture as rows.
      const d1 = d1State.db;
      const now = Date.now();
      const garageId = roleDetails.role === 'garage' ? roleDetails.entityId : null;
      await upsertSession(d1, {
        role: roleDetails.role, uid: roleDetails.uid, sessionId,
        entityId: roleDetails.entityId, garageId,
        isActive: true, lastActive: now, createdAt: now, updatedAt: now
      });
      await upsertSessionIndex(d1, {
        id: hashSessionId(`${roleDetails.uid}:${sessionId}`),
        uid: roleDetails.uid,
        sessionHash: hashSessionId(sessionId),
        role: roleDetails.role,
        entityCollection: roleDetails.collection,
        entityId: roleDetails.entityId,
        garageId,
        isActive: true,
        lastActive: now,
        updatedAt: now
      });
      if (roleDetails.role === 'admin') {
        await d1.prepare('INSERT OR IGNORE INTO admin_settings (id, updatedAt) VALUES (?, ?)').bind('auth_pin', now).run();
      }
      if (roleDetails.role === 'delegate') {
        await d1.prepare('INSERT OR IGNORE INTO delegates (id, updatedAt) VALUES (?, ?)').bind(roleDetails.entityId, now).run();
      }
      if (roleDetails.role === 'garage') {
        await d1.prepare('INSERT OR IGNORE INTO garages (id, updatedAt) VALUES (?, ?)').bind(roleDetails.entityId, now).run();
      }
    }
    defaultSessionHeader = { 'x-session-id': sessionId };
  }
  return api.fetch(new Request(`http://localhost${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...defaultSessionHeader,
      ...(init.headers || {})
    }
  }));
}

describe('Worker role and garage-scope authorization matrix', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
    // PR-F: clear auth caches between tests so each test sees a fresh
    // (uncached) auth flow. Without this, the first test's session
    // resolution populates the cache, and subsequent tests hit the cache
    // (0 Firestore reads) — which breaks assertions on requestedPaths.
    __resetAllAuthCachesForTests();
    mockDb.seed('garages/garage-a', { id: 'garage-a', name: 'Garage Alpha' });
    mockDb.seed('garages/garage-b', { id: 'garage-b', name: 'Garage Beta' });
  });

  it.each([
    ['admin', tokens.admin, 200],
    ['garage owner in own garage', tokens.garage, 200],
    ['delegate without garage principal scope', tokens.delegate, 403]
  ])('applies direct garage-read scope for %s', async (_label, token, expectedStatus) => {
    const response = await call('/api/garages/garage-a', token);
    expect(response.status).toBe(expectedStatus);
  });

  it.each([
    ['admin', tokens.admin],
    ['delegate', tokens.delegate],
    ['garage', tokens.garage]
  ])('rejects a %s role claim without an active server session', async (_label, token) => {
    const response = await call('/api/garages/garage-a', token, { headers: { 'x-session-id': '' } });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_REVOKED' });
  });

  it('checks only the verified role session paths for an active garage session', async () => {
    const documentPathSpy = vi.spyOn(mockDb, 'doc');
    try {
      const response = await call('/api/garages/garage-a', tokens.garage);
      expect(response.status).toBe(200);
      const requestedPaths = documentPathSpy.mock.calls.map(([path]) => path);
      expect(requestedPaths).toContain('garage_sessions/garage-uid-garage-a/sessions/matrix-session-valid-garage-token-garage-a');
      expect(requestedPaths).not.toContain('garage_sessions/garage-uid-garage-a');
      expect(requestedPaths).not.toContain('admin_sessions/garage-uid-garage-a');
      expect(requestedPaths).not.toContain('delegate_sessions/garage-uid-garage-a');
    } finally {
      documentPathSpy.mockRestore();
    }
  });

  it('resolves an indexed garage session without probing the four legacy role collections', async () => {
    const sessionId = 'indexed-garage-session';
    const uid = 'garage-uid-garage-a';
    mockDb.seed(`session_index/${hashSessionId(`${uid}:${sessionId}`)}`, {
      uid,
      sessionHash: hashSessionId(sessionId),
      role: 'garage',
      entityCollection: 'garages',
      entityId: 'garage-a',
      garageId: 'garage-a',
      isActive: true,
      lastActive: new Date()
    });
    mockDb.seed(`garage_sessions/${uid}/sessions/${sessionId}`, {
      uid, role: 'garage', entityId: 'garage-a', sessionId, isActive: true, lastActive: new Date()
    });
    mockDb.seed('garages/garage-a', { id: 'garage-a', name: 'Garage Alpha', activeSessionIds: [sessionId] });

    const documentPathSpy = vi.spyOn(mockDb, 'doc');
    try {
      const response = await call('/api/garages/garage-a', tokens.garage, { headers: { 'x-session-id': sessionId } });
      expect(response.status).toBe(200);
      const requestedPaths = documentPathSpy.mock.calls.map(([path]) => path);
      expect(requestedPaths).toContain(`session_index/${hashSessionId(`${uid}:${sessionId}`)}`);
      expect(requestedPaths).toContain(`garage_sessions/${uid}/sessions/${sessionId}`);
      expect(requestedPaths).toContain('garages/garage-a');
      expect(requestedPaths).not.toContain(`garage_sessions/${uid}`);
      expect(requestedPaths).not.toContain(`admin_sessions/${uid}`);
      expect(requestedPaths).not.toContain(`delegate_sessions/${uid}`);
    } finally {
      documentPathSpy.mockRestore();
    }
  });

  it.each([
    ['garage owner', tokens.garage],
    ['delegate', tokens.delegate]
  ])('denies %s from reading another garage by URL manipulation', async (_label, token) => {
    const response = await call('/api/garages/garage-b', token);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ success: false, error: 'FORBIDDEN: Garage scope required' });
  });

  it.each([
    ['diagnostic viewer', tokens.viewer, 403, 'FORBIDDEN'],
    ['unresolved worker fallback', tokens.worker, 401, 'SESSION_REVOKED']
  ] as const)('returns a standard error envelope for %s principals', async (_label, token, status, code) => {
    const correlationId = `role-matrix-${_label.replace(/\s+/g, '-')}`;
    const response = await call('/api/admin/delegates', token, {
      headers: { 'x-correlation-id': correlationId }
    });
    const body = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(status);
    expect(body).toMatchObject({
      success: false,
      code,
      statusCode: status,
      correlationId,
      timestamp: expect.any(String)
    });
    expect(typeof body.error).toBe('string');
  });

  it.each([
    ['/api/admin/delegates', 'GET'],
    ['/api/garages/delete', 'POST']
  ])('denies non-admin access to %s for every non-admin role', async (path, method) => {
    for (const token of [tokens.delegate, tokens.garage]) {
      const response = await call(path, token, {
        method,
        body: method === 'POST' ? JSON.stringify({ garageId: 'garage-a', amount: 10 }) : undefined
      });
      expect(response.status, `${path} with ${token}`).toBe(403);
    }
  });

  it('does not trust a client-supplied role to elevate a garage owner', async () => {
    const response = await call('/api/admin/delegates', tokens.garage, {
      headers: { 'x-test-role': 'admin' }
    });
    expect(response.status).toBe(403);
  });

  it('resolves a PIN-authenticated anonymous garage owner from the active server session', async () => {
    mockDb.seed('garage_sessions/worker-uid/sessions/garage-session-a', {
      uid: 'worker-uid',
      role: 'garage',
      entityId: 'garage-a',
      garageId: 'garage-a',
      sessionId: 'garage-session-a',
      isActive: true,
      lastActive: new Date()
    });
    mockDb.seed('garages/garage-a', {
      id: 'garage-a', name: 'Garage Alpha', activeSessionIds: ['garage-session-a'], currentSessionId: 'garage-session-a'
    });

    const own = await call('/api/garages/garage-a', 'valid-worker-token', {
      headers: { 'x-session-id': 'garage-session-a' }
    });
    expect(own.status).toBe(200);

    const crossGarage = await call('/api/garages/garage-b', 'valid-worker-token', {
      headers: { 'x-session-id': 'garage-session-a' }
    });
    expect(crossGarage.status).toBe(403);
  });

  it('resolves a PIN-authenticated anonymous admin from the active server session', async () => {
    mockDb.seed('admin_sessions/worker-uid/sessions/admin-session-a', {
      uid: 'worker-uid',
      role: 'admin',
      entityId: 'auth_pin',
      sessionId: 'admin-session-a',
      isActive: true,
      lastActive: new Date()
    });
    mockDb.seed('admin_settings/auth_pin', {
      activeSessionIds: ['admin-session-a'], currentSessionId: 'admin-session-a'
    });

    const response = await call('/api/garages/garage-a', 'valid-worker-token', {
      headers: { 'x-session-id': 'admin-session-a' }
    });
    expect(response.status).toBe(200);
  });

  it('rejects an anonymous Firebase token without a session identity', async () => {
    const response = await call('/api/admin/delegates', 'valid-worker-token');
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_REVOKED' });
  });

  it('does not let a verified role claim override a supplied inactive session identity', async () => {
    const response = await call('/api/garages/garage-a', tokens.garage, {
      headers: { 'x-session-id': 'revoked-garage-session' }
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_REVOKED' });
  });

  it('rejects a PIN session whose last active time is beyond the 24-hour limit', async () => {
    const sessionId = 'garage-session-expired';
    mockDb.seed(`garage_sessions/worker-uid/sessions/${sessionId}`, {
      uid: 'worker-uid', role: 'garage', entityId: 'garage-a', garageId: 'garage-a',
      sessionId, isActive: true, lastActive: new Date(Date.now() - 25 * 60 * 60 * 1000)
    });
    mockDb.seed('garages/garage-a', { id: 'garage-a', activeSessionIds: [sessionId] });

    const response = await call('/api/garages/garage-a', 'valid-worker-token', {
      headers: { 'x-session-id': sessionId }
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_EXPIRED' });
  });

  it('accepts a fresh active per-device PIN session even when the entity marker never listed it', async () => {
    // 2026-11-13 incident: the entity doc's activeSessionIds array has several
    // non-transactional Worker writers, so a lost or missing marker must not
    // revoke a device whose own session doc is active and fresh. The device
    // doc is the auth record; the entity marker is advisory bookkeeping.
    const sessionId = 'garage-session-marker-lost';
    mockDb.seed(`garage_sessions/worker-uid/sessions/${sessionId}`, {
      uid: 'worker-uid', role: 'garage', entityId: 'garage-a', garageId: 'garage-a',
      sessionId, isActive: true, lastActive: new Date()
    });
    mockDb.seed('garages/garage-a', { id: 'garage-a', name: 'Garage Alpha' });

    const response = await call('/api/garages/garage-a', 'valid-worker-token', {
      headers: { 'x-session-id': sessionId }
    });
    expect(response.status).toBe(200);
  });

  it('resolves a fresh active per-device PIN session', async () => {
    const sessionId = 'garage-device-session-a';
    mockDb.seed(`garage_sessions/worker-uid/sessions/${sessionId}`, {
      uid: 'worker-uid', role: 'garage', entityId: 'garage-a', garageId: 'garage-a',
      sessionId, isActive: true, lastActive: new Date()
    });
    mockDb.seed('garages/garage-a', {
      id: 'garage-a', name: 'Garage Alpha', activeSessionIds: [sessionId]
    });

    const response = await call('/api/garages/garage-a', 'valid-worker-token', {
      headers: { 'x-session-id': sessionId }
    });
    expect(response.status).toBe(200);
  });

  /** Firebase erasure PR 2 batch 5: the dashboard-summary door is D1-only — arm a fresh D1 per test. */
  const armD1 = async () => {
    d1State.db = createTestD1();
    await insertGarage(d1State.db, { id: 'garage-a', name: 'Garage Alpha', createdAt: Date.now(), updatedAt: Date.now() });
    await insertGarage(d1State.db, { id: 'garage-b', name: 'Garage Beta', createdAt: Date.now(), updatedAt: Date.now() });
  };

  it('serves a maintained dashboard summary only within the caller garage scope', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await armD1();
    await insertMaintainedSummary(d1State.db!, 'garage-a', `daily_${today}`, {
      garageId: 'garage-a',
      dateId: today,
      schemaVersion: 1,
      todayEntries: 3,
      todayExits: 1,
      todayRevenue: 120
    });
    const own = await call('/api/garages/garage-a/dashboard-summary', tokens.garage);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({
      success: true,
      data: { garageId: 'garage-a', summary: { entriesToday: 3, exitsToday: 1, grossRevenue: 120, source: 'maintained_daily_summary' } }
    });

    const crossGarage = await call('/api/garages/garage-b/dashboard-summary', tokens.garage);
    expect(crossGarage.status).toBe(403);
  });

  it('answers 404 when the maintained daily doc is missing — the stored-rebuild fallback retired with the diary', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await armD1();
    await insertMaintainedSummary(d1State.db!, 'garage-a', `daily_${today}`, {
      garageId: 'garage-a',
      dateId: today,
      schemaVersion: 1,
      todayEntries: 1,
      todayExits: 0,
      todayRevenue: 25
    });

    const primaryResponse = await call('/api/garages/garage-a/dashboard-summary', tokens.garage);
    expect(primaryResponse.status).toBe(200);

    // Owner decision 2026-11-30 (D5 diary retirement): rebuild-projections
    // — the only writer of dashboard_summary/current — is gone, so the
    // stored-rebuild fallback is gone with it. A missing maintained daily
    // doc now answers 404 DASHBOARD_SUMMARY_NOT_READY, the same error the
    // old code served whenever no same-day rebuild existed.
    d1State.db = createTestD1();
    await insertGarage(d1State.db, { id: 'garage-a', name: 'Garage Alpha', createdAt: Date.now(), updatedAt: Date.now() });
    // A stored doc left over from the rebuild era (Firestore legacy data)
    // must not resurrect the read either.
    mockDb.seed('garages/garage-a/dashboard_summary/current', {
      dateId: today,
      rebuiltAt: new Date().toISOString(),
      activeVehicleCount: 1,
      entriesToday: 1,
      exitsToday: 0,
      grossRevenue: 25,
      refundTotal: 0,
      netRevenue: 25
    });
    __resetAllAuthCachesForTests();
    const response = await call('/api/garages/garage-a/dashboard-summary', tokens.garage);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'DASHBOARD_SUMMARY_NOT_READY' });
  });

  it('serves the dashboard summary from maintained_summary/daily as the primary source', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await armD1();
    await insertMaintainedSummary(d1State.db!, 'garage-a', `daily_${today}`, {
      garageId: 'garage-a',
      dateId: today,
      schemaVersion: 1,
      todayEntries: 3,
      todayExits: 1,
      todayRevenue: 75
    });

    const response = await call('/api/garages/garage-a/dashboard-summary', tokens.garage);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.data.summary.source).toBe('maintained_daily_summary');
    expect(body.data.summary.entriesToday).toBe(3);
    expect(body.data.summary.exitsToday).toBe(1);
    expect(body.data.summary.grossRevenue).toBe(75);
  });

  it('never serves the stored rebuild doc — it retired with the movement diary', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await armD1();
    // A stored doc left over from the rebuild era must not leak into reads,
    // whether it looks fresh or stale — no code writes or reads it anymore.
    mockDb.seed('garages/garage-a/dashboard_summary/current', {
      dateId: today,
      rebuiltAt: new Date().toISOString(),
      activeVehicleCount: 4,
      entriesToday: 2,
      exitsToday: 1,
      grossRevenue: 80,
      refundTotal: 0,
      netRevenue: 80
    });

    const response = await call('/api/garages/garage-a/dashboard-summary', tokens.garage);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'DASHBOARD_SUMMARY_NOT_READY' });
  });

  it('prefers the maintained summary carsInside over the garage-doc counter (PR C)', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    await armD1();
    await insertMaintainedSummary(d1State.db!, 'garage-a', `daily_${today}`, {
      garageId: 'garage-a',
      dateId: today,
      schemaVersion: 1,
      todayEntries: 1,
      todayExits: 0,
      todayRevenue: 10
    });
    // The garage doc in this suite carries no carsInside, so a drifted or
    // missing raw counter would serve 0 — the maintained copy must win.
    await insertMaintainedSummary(d1State.db!, 'garage-a', 'current', {
      garageId: 'garage-a',
      schemaVersion: 1,
      carsInside: 2
    });

    const response = await call('/api/garages/garage-a/dashboard-summary', tokens.garage);

    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.data.summary.source).toBe('maintained_daily_summary');
    expect(body.data.summary.activeVehicleCount).toBe(2);
  });
});
