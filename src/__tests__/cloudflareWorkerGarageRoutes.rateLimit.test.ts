import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestD1 } from '../../server/db/testD1';
import { api, d1State } from './cloudflareWorkerGarageRoutes.testUtils';

describe('financial rate limiter — no-var fail-open trap lock (C3 fix)', () => {
  // C3 fix regression test: after deleting the backend-flag, the
  // financial rate limiter must engage whenever DB is bound — even when
  // no backend var is set (as in local dev). Before the fix, the limiter
  // resolved the backend flag to false without the var, silently
  // fail-opening money routes in dev. This test locks the fix: with DB
  // bound and NO backend var at all, the 30/min enforcement path runs
  // and the 31st request gets 429.
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const baseEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };

  beforeEach(() => {
    d1State.db = createTestD1();
  });

  afterEach(() => {
    d1State.db = null;
  });

  it('engages the limiter with DB bound and no backend var (no fail-open)', async () => {
    // env has DB bound and NO backend var — the exact trap that can never
    // silently return.
    const env = { ...baseEnv, DB: d1State.db };

    // Exhaust the 30-request window with valid admin-token requests to the
    // garage create route (which is guarded by enforceWorkerFinancialRateLimit).
    // Each request uses a unique name+phone+pin so they don't collide on
    // identity checks and all reach the limiter.
    for (let i = 0; i < 30; i += 1) {
      const res = await api.fetch(new Request('http://localhost/api/garages/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
        body: JSON.stringify({
          name: `TrapLock Garage ${i}`,
          phone: `01099${String(i).padStart(6, '0')}`,
          pin: String(10000 + i),
          isTrial: true
        })
      }), env);
      // The first 30 should not be rate-limited (they may fail on other
      // validation, but never with 429 RATE_LIMIT_EXCEEDED).
      expect(res.status).not.toBe(429);
    }

    // The 31st request must get 429 — the limiter engaged.
    const blocked = await api.fetch(new Request('http://localhost/api/garages/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        name: 'TrapLock Garage 31',
        phone: '010993000031',
        pin: '99931',
        isTrial: true
      })
    }), env);
    expect(blocked.status).toBe(429);
    const blockedBody = await blocked.json() as any;
    expect(blockedBody.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
