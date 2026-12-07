import { afterEach, describe, expect, it, vi } from 'vitest';

// The growth cleanup (audit 2026-11-21) piggybacks on the scheduled handler.
// Its Firebase calls are inert here — the clock is pinned to a time INSIDE the
// cleanup's once-a-day Cairo window (04:00-04:04) so the assertion stays
// deterministic; in-window behavior is covered by growthCleanup.test.ts.
vi.mock('./firebaseAdmin', () => ({
  adminDb: {
    collection: vi.fn(() => {
      const query: any = { where: vi.fn(() => query), limit: vi.fn(() => query), get: vi.fn(async () => ({ empty: true, docs: [] })) };
      return query;
    }),
    collectionGroup: vi.fn(() => {
      const query: any = { where: vi.fn(() => query), limit: vi.fn(() => query), get: vi.fn(async () => ({ empty: true, docs: [] })) };
      return query;
    }),
    batch: vi.fn(() => ({ delete: vi.fn(), commit: vi.fn(async () => undefined) })),
    doc: vi.fn((path: string) => ({ path }))
  },
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }), delete: () => ({ __op: 'delete' }) }
}));

import { scheduled } from './cloudflareWorker';
import { createTestD1 } from './db/testD1';
import { getSession, getSessionIndex, upsertSession, upsertSessionIndex } from './db/repos/sessions';
import { hashSessionId } from './auth/sessionMarkers';
import { insertActivityLog } from './db/repos/activityLogs';
import { idempotencyRecordId } from './db/repos/idempotency';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('nightly maintenance cron', () => {
  it('runs the growth cleanup when the pinned time is inside the daily window', async () => {
    const waitUntil = vi.fn(async (promise: Promise<unknown>) => { await promise; });
    // Pinned to Cairo 04:02 (UTC 02:02 in winter) — inside 04:00-04:04.
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));

    await scheduled({}, {}, { waitUntil }, inWindow);

    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the pinned time is outside the cleanup window', async () => {
    const waitUntil = vi.fn();
    // Pinned to Cairo 13:30 — far outside the 04:00-04:04 cleanup window.
    await scheduled({}, {}, { waitUntil }, new Date(Date.UTC(2026, 0, 15, 11, 30)));

    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('never surfaces cleanup failures from the cron run', async () => {
    const waitUntil = vi.fn(async (promise: Promise<unknown>) => { await promise; });
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));

    // Resolving the waitUntil promise must not throw even if cleanup rejects.
    await expect(scheduled({}, {}, { waitUntil }, inWindow)).resolves.toBeUndefined();
  });

  it('sweeps expired D1 sessions and drains their index rows under DATA_BACKEND=d1', async () => {
    const db = createTestD1();
    const now = Date.now();
    await upsertSession(db, { role: 'delegate', uid: 'live-uid', sessionId: 'live-sess', entityId: 'del-1', isActive: true, lastActive: now, updatedAt: now });
    await upsertSession(db, { role: 'delegate', uid: 'stale-uid', sessionId: 'stale-sess', entityId: 'del-1', isActive: true, lastActive: now - 25 * 60 * 60 * 1000, updatedAt: now });
    await upsertSessionIndex(db, { id: hashSessionId('stale-uid:stale-sess'), uid: 'stale-uid', sessionHash: hashSessionId('stale-sess'), role: 'delegate', entityCollection: 'delegates', entityId: 'del-1', isActive: true, lastActive: now - 25 * 60 * 60 * 1000, updatedAt: now });
    await upsertSessionIndex(db, { id: hashSessionId('live-uid:live-sess'), uid: 'live-uid', sessionHash: hashSessionId('live-sess'), role: 'delegate', entityCollection: 'delegates', entityId: 'del-1', isActive: true, lastActive: now, updatedAt: now });

    const waitUntil = vi.fn((promise: Promise<unknown>) => promise);
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));
    await scheduled({}, { DATA_BACKEND: 'd1', DB: db }, { waitUntil }, inWindow);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    await (waitUntil.mock.calls[0]?.[0] as Promise<unknown>);
    expect((await getSession(db, 'delegate', 'stale-uid', 'stale-sess'))!.isActive).toBe(false);
    expect((await getSession(db, 'delegate', 'live-uid', 'live-sess'))!.isActive).toBe(true);
    expect((await getSessionIndex(db, hashSessionId('stale-uid:stale-sess')))).toBeNull();
    expect((await getSessionIndex(db, hashSessionId('live-uid:live-sess')))! .isActive).toBe(true);
  });

  it('drains expired idempotency records and activity logs under DATA_BACKEND=d1', async () => {
    const db = createTestD1();
    const now = Date.now();
    const expiredId = idempotencyRecordId('expired-key', '/api/x');
    const liveId = idempotencyRecordId('live-key', '/api/x');
    await db.prepare(
      'INSERT INTO idempotency_records (id, endpoint, createdAt, expiresAt) VALUES (?, ?, ?, ?)'
    ).bind(expiredId, '/api/x', now - 2 * 24 * 60 * 60 * 1000, now - 1000).run();
    await db.prepare(
      'INSERT INTO idempotency_records (id, endpoint, createdAt, expiresAt) VALUES (?, ?, ?, ?)'
    ).bind(liveId, '/api/x', now, now + 24 * 60 * 60 * 1000).run();
    await insertActivityLog(db, {
      id: 'log_expired', garageId: 'g-1', actionType: 'checkin', actorUid: null, actorRole: null,
      timestamp: now - 40 * 24 * 60 * 60 * 1000, expireAt: now - 1000, payload: {}, createdAt: now - 40 * 24 * 60 * 60 * 1000
    });
    await insertActivityLog(db, {
      id: 'log_live', garageId: 'g-1', actionType: 'checkin', actorUid: null, actorRole: null,
      timestamp: now, expireAt: now + 24 * 60 * 60 * 1000, payload: {}, createdAt: now
    });

    const waitUntil = vi.fn((promise: Promise<unknown>) => promise);
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));
    await scheduled({}, { DATA_BACKEND: 'd1', DB: db }, { waitUntil }, inWindow);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    await (waitUntil.mock.calls[0]?.[0] as Promise<unknown>);
    const idemLeft = await db.prepare('SELECT id FROM idempotency_records').all();
    expect(idemLeft.results?.map((r: any) => r.id)).toEqual([liveId]);
    const logsLeft = await db.prepare('SELECT id FROM activity_logs').all();
    expect(logsLeft.results?.map((r: any) => r.id)).toEqual(['log_live']);
  });

  it('leaves D1 sessions untouched outside the cleanup window', async () => {
    const db = createTestD1();
    const now = Date.now();
    await upsertSession(db, { role: 'delegate', uid: 'stale-uid', sessionId: 'stale-sess', entityId: 'del-1', isActive: true, lastActive: now - 25 * 60 * 60 * 1000, updatedAt: now });

    const waitUntil = vi.fn();
    await scheduled({}, { DATA_BACKEND: 'd1', DB: db }, { waitUntil }, new Date(Date.UTC(2026, 0, 15, 11, 30)));

    expect(waitUntil).not.toHaveBeenCalled();
    expect((await getSession(db, 'delegate', 'stale-uid', 'stale-sess'))!.isActive).toBe(true);
  });
});
