import { beforeEach, describe, expect, it } from 'vitest';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../workerTestD1';
import { createTestD1, type TestD1 } from '../db/testD1';

const d1State: D1BackendTestState = { db: null };

import { api } from '../api';
installWorkerTestSessionHeaders(api, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { ENVIRONMENT: 'production' };

async function seedExhaustedWindow(db: TestD1, actorUid: string) {
  const now = Date.now();
  await db.prepare('INSERT INTO rate_limits (id, count, resetAt, expiresAt) VALUES (?, ?, ?, ?)')
    .bind(`fin:${actorUid}`, 30, now + 60_000, now + 60_000)
    .run();
  d1State.db = db;
}

async function post(path: string, token: string, body: Record<string, unknown>) {
  return api.fetch(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }), workerEnv);
}

const cases = [
  { name: 'catalog save', path: '/api/admin/packages', token: 'valid-admin-token', actorUid: 'admin-uid', body: { packages: [] } },
  { name: 'package activation', path: '/api/admin/activate-package', token: 'valid-admin-token', actorUid: 'admin-uid', body: {} },
  { name: 'garage payment request creation', path: '/api/garages/package-requests', token: 'valid-garage-token-g1', actorUid: 'garage-uid-g1', body: {} },
  { name: 'package request approval', path: '/api/admin/package-requests/request-1/approve', token: 'valid-admin-token', actorUid: 'admin-uid', body: {} },
  { name: 'package request rejection', path: '/api/admin/package-requests/request-1/reject', token: 'valid-admin-token', actorUid: 'admin-uid', body: {} },
  { name: 'settlement alias', path: '/api/delegate/withdraw-commission', token: 'valid-admin-token', actorUid: 'admin-uid', body: { id: 'delegate-1' } },
  { name: 'settlement route', path: '/api/delegates/settle-account', token: 'valid-admin-token', actorUid: 'admin-uid', body: { id: 'delegate-1' } }
];

describe('financial route rate limiting', () => {
  beforeEach(() => {
    d1State.db = null;
  });

  for (const testCase of cases) {
    it(`applies the limiter to ${testCase.name}`, async () => {
      const db = createTestD1();
      await seedExhaustedWindow(db, testCase.actorUid);

      const response = await post(testCase.path, testCase.token, testCase.body);

      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ success: false, code: 'RATE_LIMIT_EXCEEDED' });
    });
  }
});
