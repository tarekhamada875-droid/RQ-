import { afterEach, describe, expect, it, vi } from 'vitest';

// Nightly maintenance cron: with no D1 backend bound the cron is a no-op;
// with a binding, only the pure window helper runs.

import { scheduled } from './cloudflareWorker';
import { createTestD1 } from './db/testD1';
import { getSession, getSessionIndex, upsertSession, upsertSessionIndex } from './db/repos/sessions';
import { hashSessionId } from './auth/sessionMarkers';
import { insertActivityLog } from './db/repos/activityLogs';
import { idempotencyRecordId } from './db/repos/idempotency';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('nightly maintenance cron', () => {
  it('is a no-op in-window when no D1 backend is bound', async () => {
    // With no D1 binding, the cron does nothing.
    const waitUntil = vi.fn();
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));

    await scheduled({}, {}, { waitUntil }, inWindow);

    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('does nothing when the pinned time is outside the cleanup window', async () => {
    const waitUntil = vi.fn();
    // Pinned to Cairo 13:30 — far outside the 04:00-04:04 cleanup window.
    await scheduled({}, { DB: createTestD1() }, { waitUntil }, new Date(Date.UTC(2026, 0, 15, 11, 30)));

    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('never surfaces cleanup failures from the cron run', async () => {
    const waitUntil = vi.fn(async (promise: Promise<unknown>) => { await promise; });
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));

    // Resolving the waitUntil promise must not throw even if cleanup rejects.
    await expect(scheduled({}, { DB: createTestD1() }, { waitUntil }, inWindow)).resolves.toBeUndefined();
  });

  it('sweeps expired D1 sessions and drains their index rows', async () => {
    const db = createTestD1();
    const now = Date.now();
    await upsertSession(db, { role: 'delegate', uid: 'live-uid', sessionId: 'live-sess', entityId: 'del-1', isActive: true, lastActive: now, updatedAt: now });
    await upsertSession(db, { role: 'delegate', uid: 'stale-uid', sessionId: 'stale-sess', entityId: 'del-1', isActive: true, lastActive: now - 25 * 60 * 60 * 1000, updatedAt: now });
    await upsertSessionIndex(db, { id: hashSessionId('stale-uid:stale-sess'), uid: 'stale-uid', sessionHash: hashSessionId('stale-sess'), role: 'delegate', entityCollection: 'delegates', entityId: 'del-1', isActive: true, lastActive: now - 25 * 60 * 60 * 1000, updatedAt: now });
    await upsertSessionIndex(db, { id: hashSessionId('live-uid:live-sess'), uid: 'live-uid', sessionHash: hashSessionId('live-sess'), role: 'delegate', entityCollection: 'delegates', entityId: 'del-1', isActive: true, lastActive: now, updatedAt: now });

    const waitUntil = vi.fn((promise: Promise<unknown>) => promise);
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));
    await scheduled({}, { DB: db }, { waitUntil }, inWindow);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    await (waitUntil.mock.calls[0]?.[0] as Promise<unknown>);
    expect((await getSession(db, 'delegate', 'stale-uid', 'stale-sess'))!.isActive).toBe(false);
    expect((await getSession(db, 'delegate', 'live-uid', 'live-sess'))!.isActive).toBe(true);
    expect((await getSessionIndex(db, hashSessionId('stale-uid:stale-sess')))).toBeNull();
    expect((await getSessionIndex(db, hashSessionId('live-uid:live-sess')))! .isActive).toBe(true);
  });

  it('preserves stale garage sessions during nightly cleanup', async () => {
    const db = createTestD1();
    const now = Date.now();
    const stale = now - 25 * 60 * 60 * 1000;
    await upsertSession(db, { role: 'garage', uid: 'garage-offline', sessionId: 'garage-sess', entityId: 'g-1', isActive: true, lastActive: stale, updatedAt: stale });
    await upsertSessionIndex(db, { id: hashSessionId('garage-offline:garage-sess'), uid: 'garage-offline', sessionHash: hashSessionId('garage-sess'), role: 'garage', entityCollection: 'garages', entityId: 'g-1', isActive: true, lastActive: stale, updatedAt: stale });

    const waitUntil = vi.fn((promise: Promise<unknown>) => promise);
    await scheduled({}, { DB: db }, { waitUntil }, new Date(Date.UTC(2026, 0, 15, 2, 2)));
    await (waitUntil.mock.calls[0]?.[0] as Promise<unknown>);

    expect((await getSession(db, 'garage', 'garage-offline', 'garage-sess'))!.isActive).toBe(true);
    expect((await getSessionIndex(db, hashSessionId('garage-offline:garage-sess')))!.isActive).toBe(true);
  });

  it('drains expired idempotency records and activity logs', async () => {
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
    await scheduled({}, { DB: db }, { waitUntil }, inWindow);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    await (waitUntil.mock.calls[0]?.[0] as Promise<unknown>);
    const idemLeft = await db.prepare('SELECT id FROM idempotency_records').all();
    expect(idemLeft.results?.map((r: any) => r.id)).toEqual([liveId]);
    const logsLeft = await db.prepare('SELECT id FROM activity_logs').all();
    expect(logsLeft.results?.map((r: any) => r.id)).toEqual(['log_live']);
  });

  it('shares one delete budget across cleanup families and drains the backlog on a later run', async () => {
    const db = createTestD1();
    const now = Date.now();
    const expired = now - 1000;
    await upsertSessionIndex(db, {
      id: 'expired-index', uid: 'stale-uid', sessionHash: hashSessionId('stale-sess'), role: 'delegate',
      entityCollection: 'delegates', entityId: 'del-1', isActive: false,
      lastActive: now - 25 * 60 * 60 * 1000, updatedAt: now
    });
    await db.prepare(
      'INSERT INTO idempotency_records (id, endpoint, createdAt, expiresAt) VALUES (?, ?, ?, ?)'
    ).bind('expired-idem', '/api/x', now - 1000, expired).run();
    await insertActivityLog(db, {
      id: 'expired-log', garageId: 'g-1', actionType: 'checkin', timestamp: expired,
      expireAt: expired, payload: {}, createdAt: expired
    });
    await db.prepare(
      'INSERT INTO rate_limits (id, count, resetAt, expiresAt) VALUES (?, ?, ?, ?)'
    ).bind('fin:expired', 1, expired, expired).run();

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const run = async () => {
      const waitUntil = vi.fn((promise: Promise<unknown>) => promise);
      await scheduled(
        {},
        { DB: db, CLEANUP_DELETE_BUDGET_PER_RUN: '2' },
        { waitUntil },
        new Date(Date.UTC(2026, 0, 15, 2, 2))
      );
      await (waitUntil.mock.calls[0]?.[0] as Promise<unknown>);
    };
    const remaining = async () => {
      const [index, idem, logs, rates] = await Promise.all([
        db.prepare('SELECT id FROM session_index').all(),
        db.prepare('SELECT id FROM idempotency_records').all(),
        db.prepare('SELECT id FROM activity_logs').all(),
        db.prepare('SELECT id FROM rate_limits').all()
      ]);
      return [index, idem, logs, rates].reduce((total, result) => total + (result.results?.length ?? 0), 0);
    };

    await run();
    expect(await remaining()).toBe(2);
    expect(warning.mock.calls.some(([message]) => message === '[Worker Cleanup] CAP REACHED')).toBe(true);

    await run();
    expect(await remaining()).toBe(0);
  });

  it('leaves D1 sessions untouched outside the cleanup window', async () => {
    const db = createTestD1();
    const now = Date.now();
    await upsertSession(db, { role: 'delegate', uid: 'stale-uid', sessionId: 'stale-sess', entityId: 'del-1', isActive: true, lastActive: now - 25 * 60 * 60 * 1000, updatedAt: now });

    const waitUntil = vi.fn();
    await scheduled({}, { DB: db }, { waitUntil }, new Date(Date.UTC(2026, 0, 15, 11, 30)));

    expect(waitUntil).not.toHaveBeenCalled();
    expect((await getSession(db, 'delegate', 'stale-uid', 'stale-sess'))!.isActive).toBe(true);
  });
});
