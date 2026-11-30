import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Day 2 of the scale-readiness plan (2026-11-23): nightly cleanup of orphaned
// Firebase Auth anonymous accounts. Tests follow the growthCleanup.test.ts
// pattern: mock adminAuth.listUsers + adminAuth.deleteUser, verify the cron
// self-gates to the daily window, never touches non-anonymous users, and
// never lets a per-user failure abort the whole run.
//
// A5 (2026-11-30): the cron must additionally refuse to delete a uid that
// still holds a Worker-honorable session. The firebaseAdmin mock below
// includes a minimal Firestore query/doc surface backed by sessionStore —
// maps keyed like the real session records (device docs per
// `{role}_sessions/{uid}/sessions` query, root docs keyed by
// `{role}_sessions/{uid}`). Default state is EMPTY, which is why every
// pre-A5 test keeps passing unchanged: "no session records" is the norm for
// genuinely orphaned accounts.

const sessionStore = vi.hoisted(() => ({
  deviceDocs: new Map<string, Array<{ collection: string; data: any }>>(),
  rootDocs: new Map<string, Record<string, any>>(),
}));

vi.mock('./firebaseAdmin', () => {
  const adminAuth = {
    listUsers: vi.fn(async (_maxResults: number, _pageToken?: string) => ({
      users: [],
      nextPageToken: undefined,
    })),
    deleteUser: vi.fn(async (_uid: string) => {}),
  };

  // Minimal mirror of the REST translator's query semantics for exactly the
  // two shapes anonAuthCleanup uses: an ordered device-doc query and a root
  // doc get. Ordered queries exclude docs missing the orderBy field (real
  // Firestore behavior) and sort freshest-first.
  const lastActiveMs = (raw: any): number =>
    raw?.toDate ? raw.toDate().getTime() : new Date(raw || 0).getTime();

  const adminDb = {
    collection(path: string) {
      const query: any = {
        where: () => query,
        orderBy: () => query,
        limit: () => query,
        get: async () => {
          const match = /^(.+)\/([^/]+)\/sessions$/.exec(path);
          if (!match) throw new Error(`unexpected collection path in anon-cleanup test: ${path}`);
          const [, roleSessions, uid] = match;
          const entries = (sessionStore.deviceDocs.get(uid) || [])
            .filter((entry) => entry.collection === roleSessions)
            .filter((entry) => entry.data.lastActive !== undefined)
            .sort((a, b) => lastActiveMs(b.data.lastActive) - lastActiveMs(a.data.lastActive))
            .slice(0, 10);
          const docs = entries.map((entry) => ({ data: () => entry.data }));
          return { empty: docs.length === 0, size: docs.length, docs };
        },
      };
      return query;
    },
    doc(path: string) {
      return {
        get: async () => {
          if (!/^[\w]+\/[^/]+$/.test(path)) {
            throw new Error(`unexpected doc path in anon-cleanup test: ${path}`);
          }
          const rootDoc = sessionStore.rootDocs.get(path);
          return { exists: Boolean(rootDoc), data: () => rootDoc || {} };
        },
      };
    },
  };

  return { adminDb, adminAuth };
});
vi.mock('./projections', () => ({
  getCairoDateKey: vi.fn(() => '2026-11-23'),
}));

import { runAnonAuthCleanupOncePerDay, isAnonCleanupWindow, isStaleAnonymousAccount, uidHasWorkerHonorableSession } from './anonAuthCleanup';
import { adminAuth, adminDb } from './firebaseAdmin';

function atCairo(hour: number, minute: number): Date {
  // Winter Cairo is UTC+2; pick a winter date so the offset is stable.
  return new Date(Date.UTC(2026, 0, 15, hour - 2, minute, 0));
}

describe('anonAuthCleanup — window + decision logic', () => {
  it('isAnonCleanupWindow true only in 04:30–04:34 Cairo', () => {
    expect(isAnonCleanupWindow(atCairo(4, 30))).toBe(true);
    expect(isAnonCleanupWindow(atCairo(4, 32))).toBe(true);
    expect(isAnonCleanupWindow(atCairo(4, 34))).toBe(true);
    expect(isAnonCleanupWindow(atCairo(4, 29))).toBe(false);
    expect(isAnonCleanupWindow(atCairo(4, 35))).toBe(false);
    expect(isAnonCleanupWindow(atCairo(3, 30))).toBe(false);
    expect(isAnonCleanupWindow(atCairo(5, 0))).toBe(false);
    // Important: must NOT collide with growthCleanup (04:00–04:04)
    expect(isAnonCleanupWindow(atCairo(4, 0))).toBe(false);
    expect(isAnonCleanupWindow(atCairo(4, 4))).toBe(false);
  });
});

describe('isStaleAnonymousAccount — pure decision logic', () => {
  const now = new Date('2026-01-15T02:30:00Z'); // matches atCairo(4, 30) on Jan 15 2026
  const thirtyOneDaysAgo = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000);
  const twentyNineDaysAgo = new Date(now.getTime() - 29 * 24 * 60 * 60 * 1001);
  const ms31 = String(thirtyOneDaysAgo.getTime());
  const ms29 = String(twentyNineDaysAgo.getTime());

  it('keeps a user with providerUserInfo (real signed-in user)', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', providerUserInfo: [{ providerId: 'google.com' }], lastLoginAt: ms31 }, now);
    expect(decision.stale).toBe(false);
    expect(decision.reason).toBe('has_provider');
  });

  it('keeps a user with email (real signed-in user)', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', email: 'a@b.c', providerUserInfo: [], lastLoginAt: ms31 }, now);
    expect(decision.stale).toBe(false);
    expect(decision.reason).toBe('has_email_or_phone');
  });

  it('keeps a user with phoneNumber (real signed-in user)', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', phoneNumber: '+201200000000', providerUserInfo: [], lastLoginAt: ms31 }, now);
    expect(decision.stale).toBe(false);
    expect(decision.reason).toBe('has_email_or_phone');
  });

  it('deletes an anonymous user with lastLoginAt older than 30 days', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', providerUserInfo: [], lastLoginAt: ms31 }, now);
    expect(decision.stale).toBe(true);
  });

  it('keeps an anonymous user with lastLoginAt less than 30 days old', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', providerUserInfo: [], lastLoginAt: ms29 }, now);
    expect(decision.stale).toBe(false);
    expect(decision.reason).toBe('too_recent');
  });

  it('keeps an anonymous user with no lastLoginAt (safer than guessing)', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', providerUserInfo: [] }, now);
    expect(decision.stale).toBe(false);
    expect(decision.reason).toBe('no_last_login');
  });

  it('keeps an anonymous user with invalid lastLoginAt (safer than guessing)', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', providerUserInfo: [], lastLoginAt: 'not-a-number' }, now);
    expect(decision.stale).toBe(false);
    expect(decision.reason).toBe('invalid_last_login');
  });

  it('handles numeric lastLoginAt (some clients return numbers)', () => {
    const decision = isStaleAnonymousAccount({ localId: 'u1', providerUserInfo: [], lastLoginAt: thirtyOneDaysAgo.getTime() }, now);
    expect(decision.stale).toBe(true);
  });

  it('rejects invalid user records', () => {
    expect(isStaleAnonymousAccount(null, now)).toEqual({ stale: false, reason: 'invalid_record' });
    expect(isStaleAnonymousAccount(undefined, now)).toEqual({ stale: false, reason: 'invalid_record' });
    expect(isStaleAnonymousAccount('string', now)).toEqual({ stale: false, reason: 'invalid_record' });
  });
});

describe('runAnonAuthCleanupOncePerDay — cron flow', () => {
  // Fixed "now" matching the cron invocation so test dates are deterministic.
  const nowRef = atCairo(4, 30);
  const oldMs = String(nowRef.getTime() - 31 * 24 * 60 * 60 * 1000);
  const recentMs = String(nowRef.getTime() - 5 * 24 * 60 * 60 * 1000);

  beforeEach(() => {
    (adminAuth as any).listUsers.mockClear();
    (adminAuth as any).deleteUser.mockClear();
    sessionStore.deviceDocs.clear();
    sessionStore.rootDocs.clear();
  });
  afterEach(() => vi.clearAllMocks());

  it('does nothing outside the daily window', async () => {
    const result = await runAnonAuthCleanupOncePerDay(atCairo(13, 0));
    expect(result.ran).toBe(false);
    expect(result.reason).toContain('outside_daily_window');
    expect(result.scanned).toBe(0);
    expect(result.deleted).toBe(0);
    expect((adminAuth as any).listUsers).not.toHaveBeenCalled();
  });

  it('scans users, deletes stale anonymous ones, keeps the rest', async () => {
    (adminAuth as any).listUsers.mockImplementationOnce(async () => ({
      users: [
        { localId: 'anon-old-1', providerUserInfo: [], lastLoginAt: oldMs }, // stale → delete
        { localId: 'anon-recent', providerUserInfo: [], lastLoginAt: recentMs }, // active → keep
        { localId: 'real-google', providerUserInfo: [{ providerId: 'google.com' }], lastLoginAt: oldMs }, // has provider → keep
        { localId: 'anon-old-2', providerUserInfo: [], lastLoginAt: oldMs }, // stale → delete
        { localId: 'anon-nologin', providerUserInfo: [] }, // no lastLogin → keep (safer)
        { localId: 'anon-old-3', providerUserInfo: [], lastLoginAt: oldMs }, // stale → delete
      ],
      nextPageToken: undefined,
    }));

    const result = await runAnonAuthCleanupOncePerDay(nowRef);

    expect(result.ran).toBe(true);
    expect(result.scanned).toBe(6);
    expect(result.deleted).toBe(3);
    expect(result.skippedActive).toBe(1);
    expect(result.skippedHasProvider).toBe(1);
    expect(result.skippedUnknown).toBe(1);
    expect((adminAuth as any).deleteUser).toHaveBeenCalledTimes(3);
    expect((adminAuth as any).deleteUser).toHaveBeenCalledWith('anon-old-1');
    expect((adminAuth as any).deleteUser).toHaveBeenCalledWith('anon-old-2');
    expect((adminAuth as any).deleteUser).toHaveBeenCalledWith('anon-old-3');
  });

  it('paginates through nextPageToken until exhausted', async () => {
    (adminAuth as any).listUsers
      .mockImplementationOnce(async () => ({
        users: [{ localId: 'page1-anon', providerUserInfo: [], lastLoginAt: oldMs }],
        nextPageToken: 'page2-token',
      }))
      .mockImplementationOnce(async () => ({
        users: [{ localId: 'page2-anon', providerUserInfo: [], lastLoginAt: oldMs }],
        nextPageToken: undefined,
      }));

    const result = await runAnonAuthCleanupOncePerDay(nowRef);

    expect(result.scanned).toBe(2);
    expect(result.deleted).toBe(2);
    expect((adminAuth as any).listUsers).toHaveBeenCalledTimes(2);
    // Second call must use the pageToken from the first response.
    const secondCallArgs = (adminAuth as any).listUsers.mock.calls[1];
    expect(secondCallArgs[1]).toBe('page2-token');
  });

  it('never aborts the cron on per-user delete failure', async () => {
    (adminAuth as any).listUsers.mockImplementationOnce(async () => ({
      users: [
        { localId: 'fails', providerUserInfo: [], lastLoginAt: oldMs },
        { localId: 'succeeds', providerUserInfo: [], lastLoginAt: oldMs },
      ],
      nextPageToken: undefined,
    }));
    (adminAuth as any).deleteUser
      .mockRejectedValueOnce(new Error('FIREBASE_AUTH_DELETE_FAILED:500'))
      .mockResolvedValueOnce(undefined);

    const result = await runAnonAuthCleanupOncePerDay(nowRef);

    expect(result.ran).toBe(true);
    expect(result.deleted).toBe(1); // only the second one succeeded
    expect((adminAuth as any).deleteUser).toHaveBeenCalledTimes(2);
  });

  it('never aborts the cron on listUsers failure', async () => {
    (adminAuth as any).listUsers.mockRejectedValueOnce(new Error('FIREBASE_AUTH_LIST_FAILED:500'));

    const result = await runAnonAuthCleanupOncePerDay(nowRef);

    expect(result.ran).toBe(true);
    expect(result.scanned).toBe(0);
    expect(result.deleted).toBe(0);
    expect(result.reason).toContain('list_failed');
  });

  it('respects the MAX_DELETE_BATCH cap and leaves the rest for tomorrow', async () => {
    // 200 stale anons in a single page → cap is 100, so 100 left for tomorrow.
    const users = Array.from({ length: 200 }, (_, i) => ({
      localId: `anon-${i}`,
      providerUserInfo: [],
      lastLoginAt: oldMs,
    }));
    (adminAuth as any).listUsers.mockImplementationOnce(async () => ({
      users,
      nextPageToken: undefined,
    }));

    const result = await runAnonAuthCleanupOncePerDay(nowRef);

    expect(result.scanned).toBe(200);
    expect(result.deleted).toBe(100); // MAX_DELETE_BATCH cap
    expect((adminAuth as any).deleteUser).toHaveBeenCalledTimes(100);
  });
});

describe('uidHasWorkerHonorableSession — A5 live-session guard', () => {
  const nowRef = atCairo(4, 30);
  const freshMs = nowRef.getTime() - 60 * 60 * 1000; // 1h ago — inside the 24h idle window
  const staleMs = nowRef.getTime() - 30 * 24 * 60 * 60 * 1000; // 30d — outside it
  const freshTimestamp = { toDate: () => new Date(freshMs) }; // Firestore Timestamp shape

  beforeEach(() => {
    sessionStore.deviceDocs.clear();
    sessionStore.rootDocs.clear();
  });
  afterEach(() => vi.clearAllMocks());

  it('false when the uid has no session records at all', async () => {
    expect(await uidHasWorkerHonorableSession('uid-none', nowRef)).toBe(false);
  });

  it('true for a fresh active garage device doc (Timestamp lastActive)', async () => {
    sessionStore.deviceDocs.set('uid-garage', [
      { collection: 'garage_sessions', data: { isActive: true, lastActive: freshTimestamp } },
    ]);
    expect(await uidHasWorkerHonorableSession('uid-garage', nowRef)).toBe(true);
  });

  it('true for a fresh delegate device doc — every role collection is checked', async () => {
    sessionStore.deviceDocs.set('uid-delegate', [
      // ISO-string lastActive: the string form the Worker's tolerant parse
      // actually accepts (a millis-STRING parses to NaN and is treated as
      // expired — same verdict on both sides of the mirror).
      { collection: 'delegate_sessions', data: { isActive: true, lastActive: new Date(freshMs).toISOString() } },
    ]);
    expect(await uidHasWorkerHonorableSession('uid-delegate', nowRef)).toBe(true);
  });

  it('true for a fresh admin device doc', async () => {
    sessionStore.deviceDocs.set('uid-admin', [
      { collection: 'admin_sessions', data: { isActive: true, lastActive: freshMs } },
    ]);
    expect(await uidHasWorkerHonorableSession('uid-admin', nowRef)).toBe(true);
  });

  it('true from the legacy root doc when device docs are absent', async () => {
    sessionStore.rootDocs.set('garage_sessions/uid-root', { isActive: true, lastActive: freshTimestamp });
    expect(await uidHasWorkerHonorableSession('uid-root', nowRef)).toBe(true);
  });

  it('false when every active record is older than the 24h idle window', async () => {
    sessionStore.deviceDocs.set('uid-stale', [
      { collection: 'garage_sessions', data: { isActive: true, lastActive: staleMs } },
    ]);
    sessionStore.rootDocs.set('garage_sessions/uid-stale', { isActive: true, lastActive: staleMs });
    expect(await uidHasWorkerHonorableSession('uid-stale', nowRef)).toBe(false);
  });

  it('false when device docs are released (isActive false) even with fresh lastActive', async () => {
    sessionStore.deviceDocs.set('uid-released', [
      { collection: 'garage_sessions', data: { isActive: false, lastActive: freshTimestamp } },
    ]);
    expect(await uidHasWorkerHonorableSession('uid-released', nowRef)).toBe(false);
  });

  it('false when a doc has no lastActive (ordered query excludes it; the Worker treats it as expired)', async () => {
    sessionStore.deviceDocs.set('uid-nolastactive', [
      { collection: 'garage_sessions', data: { isActive: true } },
    ]);
    expect(await uidHasWorkerHonorableSession('uid-nolastactive', nowRef)).toBe(false);
  });

  it('finds a live session ranked below fresher released docs (freshest-first + limit)', async () => {
    sessionStore.deviceDocs.set('uid-mixed', [
      { collection: 'garage_sessions', data: { isActive: false, lastActive: { toDate: () => new Date(nowRef.getTime() - 30 * 60 * 1000) } } },
      { collection: 'garage_sessions', data: { isActive: true, lastActive: freshTimestamp } },
    ]);
    expect(await uidHasWorkerHonorableSession('uid-mixed', nowRef)).toBe(true);
  });
});

describe('runAnonAuthCleanupOncePerDay — A5 session guard in the cron flow', () => {
  const nowRef = atCairo(4, 30);
  const oldMs = String(nowRef.getTime() - 31 * 24 * 60 * 60 * 1000);
  const freshDate = new Date(nowRef.getTime() - 60 * 60 * 1000);

  beforeEach(() => {
    (adminAuth as any).listUsers.mockClear();
    (adminAuth as any).deleteUser.mockClear();
    sessionStore.deviceDocs.clear();
    sessionStore.rootDocs.clear();
  });
  afterEach(() => vi.clearAllMocks());

  it('keeps a stale anon account that still holds a Worker-honorable session', async () => {
    (adminAuth as any).listUsers.mockImplementationOnce(async () => ({
      users: [{ localId: 'anon-live-device', providerUserInfo: [], lastLoginAt: oldMs }],
      nextPageToken: undefined,
    }));
    sessionStore.deviceDocs.set('anon-live-device', [
      { collection: 'garage_sessions', data: { isActive: true, lastActive: { toDate: () => freshDate } } },
    ]);

    const result = await runAnonAuthCleanupOncePerDay(nowRef);

    expect(result.ran).toBe(true);
    expect(result.deleted).toBe(0);
    expect(result.skippedLiveSession).toBe(1);
    expect((adminAuth as any).deleteUser).not.toHaveBeenCalled();
  });

  it('deletes a stale anon whose sessions are all stale or released', async () => {
    (adminAuth as any).listUsers.mockImplementationOnce(async () => ({
      users: [{ localId: 'anon-dead-sessions', providerUserInfo: [], lastLoginAt: oldMs }],
      nextPageToken: undefined,
    }));
    sessionStore.deviceDocs.set('anon-dead-sessions', [
      { collection: 'garage_sessions', data: { isActive: true, lastActive: nowRef.getTime() - 40 * 24 * 60 * 60 * 1000 } },
      { collection: 'delegate_sessions', data: { isActive: false, lastActive: { toDate: () => freshDate } } },
    ]);
    sessionStore.rootDocs.set('garage_sessions/anon-dead-sessions', { isActive: false, lastActive: { toDate: () => freshDate } });

    const result = await runAnonAuthCleanupOncePerDay(nowRef);

    expect(result.deleted).toBe(1);
    expect(result.skippedLiveSession).toBe(0);
    expect((adminAuth as any).deleteUser).toHaveBeenCalledWith('anon-dead-sessions');
  });

  it('keeps the account when the session guard errors (never delete on a guess)', async () => {
    (adminAuth as any).listUsers.mockImplementationOnce(async () => ({
      users: [{ localId: 'anon-guard-error', providerUserInfo: [], lastLoginAt: oldMs }],
      nextPageToken: undefined,
    }));
    const originalCollection = (adminDb as any).collection;
    (adminDb as any).collection = vi.fn(() => {
      throw new Error('FIRESTORE_DOWN');
    });
    try {
      const result = await runAnonAuthCleanupOncePerDay(nowRef);
      expect(result.deleted).toBe(0);
      expect(result.skippedLiveSession).toBe(1);
      expect((adminAuth as any).deleteUser).not.toHaveBeenCalled();
    } finally {
      (adminDb as any).collection = originalCollection;
    }
  });
});
