import { describe, it, expect, beforeEach } from 'vitest';
import { __resetAllAuthCachesForTests } from '../../server/authCache';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertDelegate } from '../../server/db/repos/delegates';

const d1State: D1BackendTestState = { db: null };

import { api } from '../../server/api';
installWorkerTestSessionHeaders(api, d1State);
installD1BackendEnv(api as any, d1State);

describe('CF4 — Cloudflare Worker Read-Heavy Business Routes', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };

  beforeEach(() => {
    d1State.db = null;
    // PR-F: reset auth caches between tests so each test sees a fresh
    // (uncached) auth flow.
    __resetAllAuthCachesForTests();
  });

  it('GET /api/admin/delegates returns paginated delegates without PIN fields', async () => {
    // Firebase erasure PR 2 (2026-12-08): the delegates list route is D1-only.
    const db = createTestD1();
    const T0 = new Date('2026-10-01').getTime();
    await insertDelegate(db, {
      id: 'del-1', name: 'Delegate One', phone: '01011112222', status: 'active',
      createdAt: T0, updatedAt: T0,
      extra: { pinHash: 'hash' }
    });
    await insertDelegate(db, {
      id: 'del-2', name: 'Delegate Two', phone: '01099998888', status: 'active',
      createdAt: T0 + 86_400_000, updatedAt: T0 + 86_400_000,
      extra: { pinHash: 'hash' }
    });
    d1State.db = db;

    const res = await api.fetch(new Request('http://localhost/api/admin/delegates?limit=10', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.delegates).toHaveLength(2);
    // Ordered by createdAt desc — Delegate Two first
    expect(body.delegates[0]).toMatchObject({ name: 'Delegate Two' });
    expect(body.delegates[1]).toMatchObject({ name: 'Delegate One' });
    // PIN fields must be stripped
    expect(body.delegates[0]).not.toHaveProperty('pin');
    expect(body.delegates[0]).not.toHaveProperty('pinHash');
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
    // Perf audit F1: the duplicated `items` alias is no longer sent.
    expect(body.items).toBeUndefined();
  });

});
