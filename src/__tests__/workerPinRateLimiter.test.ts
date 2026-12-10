import { describe, expect, it, beforeEach, vi } from 'vitest';
import { PinRateLimiterDurableObject, SYSTEM_CONFIG_VERSION_BUCKET, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { hashSessionId } from '../../server/auth/sessionMarkers';
import { createTestD1 } from '../../server/db/testD1';
import { saveEntityPinD1 } from '../../server/db/writePort/pinRepo';

const mockDb = new MockFirestore();

import { api } from '../../server/api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

class MemoryStorage {
  private readonly values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }
}

class MemoryNamespace implements PinRateLimiterNamespace {
  private readonly records = new Map<string, MemoryStorage>();

  clear(): void {
    this.records.clear();
  }

  idFromName(name: string): string {
    return name;
  }

  get(id: string): { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } {
    let storage = this.records.get(id);
    if (!storage) {
      storage = new MemoryStorage();
      this.records.set(id, storage);
    }
    const object = new PinRateLimiterDurableObject({ storage });
    return { fetch: (input, init) => object.fetch(new Request(input, init)) };
  }
}

describe('Worker PIN rate limiter', () => {
  it('serializes a bounded counter and resets after the window', async () => {
    const storage = new MemoryStorage();
    const object = new PinRateLimiterDurableObject({ storage });
    const bucket = 'a'.repeat(64);

    const first = await object.fetch(new Request(`https://limiter/${bucket}`, {
      method: 'POST',
      body: JSON.stringify({ action: 'check', maxAttempts: 2, now: 1_000 })
    }));
    const second = await object.fetch(new Request(`https://limiter/${bucket}`, {
      method: 'POST',
      body: JSON.stringify({ action: 'check', maxAttempts: 2, now: 1_001 })
    }));
    const denied = await object.fetch(new Request(`https://limiter/${bucket}`, {
      method: 'POST',
      body: JSON.stringify({ action: 'check', maxAttempts: 2, now: 1_002 })
    }));
    const afterWindow = await object.fetch(new Request(`https://limiter/${bucket}`, {
      method: 'POST',
      body: JSON.stringify({ action: 'check', maxAttempts: 2, now: 62_000 })
    }));

    expect((await first.json()).allowed).toBe(true);
    expect((await second.json()).remaining).toBe(0);
    expect((await denied.json()).allowed).toBe(false);
    expect((await afterWindow.json()).allowed).toBe(true);
  });

  it('rejects malformed buckets and unsupported methods', async () => {
    const object = new PinRateLimiterDurableObject({ storage: new MemoryStorage() });
    const malformed = await object.fetch(new Request('https://limiter/not-a-hash', { method: 'POST', body: '{}' }));
    const method = await object.fetch(new Request(`https://limiter/${'b'.repeat(64)}`, { method: 'GET' }));

    expect(malformed.status).toBe(400);
    expect(method.status).toBe(405);
  });

  describe('authentication route integration', () => {
    const limiter = new MemoryNamespace();
    const ADMIN_PIN = '12345678';

    beforeEach(() => {
      mockDb.clear();
      limiter.clear();
      d1State.db = null;
    });

    // Batch 9: the PIN routes are D1-only, so every integration test arms
    // D1 and seeds the admin pin there. The in-memory limiter stays.
    async function armD1() {
      const db = createTestD1();
      await saveEntityPinD1(db, 'admin_settings', 'auth_pin', ADMIN_PIN);
      d1State.db = db;
      return db;
    }

    async function verifyPin(
      pin: string,
      sessionId: string,
      env: Record<string, unknown> = { PIN_RATE_LIMITER: limiter },
      executionContext?: unknown,
      authToken = 'valid-admin-token',
      expectedRole?: 'delegate',
      clientIp: string = '198.51.100.20'
    ) {
      return api.fetch(new Request('http://localhost/api/auth/verify-pin', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${authToken}`,
          'content-type': 'application/json',
          'cf-connecting-ip': clientIp
        },
        body: JSON.stringify({ pin, sessionId, ...(expectedRole ? { expectedRole } : {}) })
      }), env, executionContext as any);
    }

    async function postAuth(path: string, body: Record<string, unknown>, env: Record<string, unknown> = { PIN_RATE_LIMITER: limiter }) {
      return api.fetch(new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-admin-token',
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.20'
        },
        body: JSON.stringify(body)
      }), env);
    }

    it('fails closed when the production limiter binding is unavailable', async () => {
      const response = await verifyPin('87654321', 'missing-binding', {});
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ success: false, error: 'RATE_LIMITER_UNAVAILABLE' });
    });

    it('enforces the IP bucket before PIN lookup (audit N2: 5/min/IP)', async () => {
      // Audit N2 (Phase 1, 2026-11-06): the IP bucket was tightened from
      // 30 to 5 attempts/min. This test was previously called "enforces
      // the account bucket before PIN lookup" and expected 10 successes
      // before denial. Now the IP bucket (5) is the binding constraint,
      // not the account bucket (10).
      await armD1();
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const response = await verifyPin('87654321', `failed-${attempt}`);
        expect(response.status).toBe(200);
      }

      // 6th attempt from the same IP is denied by the IP bucket.
      const denied = await verifyPin('87654321', 'failed-6');
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({ success: false, error: 'RATE_LIMIT_EXCEEDED' });
    });

    it('enforces the per-target-PIN bucket regardless of IP/account (audit N2)', async () => {
      // Audit N2 (Phase 1, 2026-11-06): the per-target-PIN bucket caps the
      // rate at which any specific PIN value can be probed. Even with a
      // fresh anonymous uid (so the account bucket is reset) AND a fresh
      // IP (so the IP bucket is reset), the 16th attempt at the SAME PIN
      // is denied.
      //
      // To isolate the target-PIN bucket, each attempt uses a distinct
      // garage-token (so a distinct uid → fresh account bucket) and a
      // distinct IP (so a fresh IP bucket).
      await armD1();
      const freshPin = '99999';
      for (let attempt = 1; attempt <= 15; attempt += 1) {
        const response = await verifyPin(
          freshPin,
          `target-test-${attempt}`,
          { PIN_RATE_LIMITER: limiter },
          undefined,
          `valid-garage-token-target-${attempt}`, // distinct uid per attempt
          undefined,
          `192.0.2.${attempt}` // distinct IP per attempt
        );
        // All 15 should return 200 (PIN is wrong, but rate-limit allows).
        expect(response.status).toBe(200);
      }

      // 16th attempt with yet another fresh uid + IP — denied by target-PIN bucket.
      const denied = await verifyPin(
        freshPin,
        `target-test-16`,
        { PIN_RATE_LIMITER: limiter },
        undefined,
        `valid-garage-token-target-16`,
        undefined,
        `192.0.2.16`
      );
      expect(denied.status).toBe(429);
      const deniedBody = await denied.json();
      expect(deniedBody).toMatchObject({ success: false, error: 'RATE_LIMIT_EXCEEDED' });
    });

    it('resets account and IP buckets only after a successful session claim', async () => {
      await armD1();
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await verifyPin('87654321', `before-success-${attempt}`);
      }

      const success = await verifyPin('12345678', 'successful-session');
      expect(success.status).toBe(200);
      expect(await success.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });

      const allowedAgain = await verifyPin('87654321', 'after-success');
      expect(allowedAgain.status).toBe(200);
      expect(await allowedAgain.json()).toMatchObject({ success: false, error: 'بيانات الدخول غير صحيحة' });
    });

    it('verifies an anonymous identity and claims a PIN role without prior-role lookups', async () => {
      const db = await armD1();
      const docSpy = vi.spyOn(mockDb, 'doc');

      try {
        const response = await verifyPin('12345678', 'anonymous-login-session', undefined, undefined, 'valid-worker-token');
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });

        const requestedPaths = docSpy.mock.calls.map(([path]) => path);
        expect(requestedPaths).not.toContain('admins/worker-uid');
        expect(requestedPaths).not.toContain('garages/worker-uid');
        expect(requestedPaths).not.toContain('delegate_sessions/worker-uid');
        expect(requestedPaths).not.toContain('garage_sessions/worker-uid');
        // Batch 9: the login claim writes the D1 device row + index entry,
        // and never touches the (retired, #937) root session docs.
        expect(requestedPaths).not.toContain('admin_sessions/worker-uid');
        expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'worker-uid' AND sessionId = 'anonymous-login-session'").first() as any)?.isActive)).toBe(1);
        expect(Number((await db.prepare('SELECT isActive FROM session_index WHERE uid = ? AND id = ?')
          .bind('worker-uid', hashSessionId('worker-uid:anonymous-login-session')).first() as any)?.isActive)).toBe(1);
      } finally {
        docSpy.mockRestore();
      }
    });

    it('rejects a valid Admin PIN in Delegate-scoped login before migration or session claim', async () => {
      const db = await armD1();
      const response = await verifyPin(ADMIN_PIN, 'delegate-scope-admin-pin', undefined, undefined, 'valid-worker-token', 'delegate');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: false, error: 'بيانات الدخول غير صحيحة' });
      expect(Number((await db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE uid = 'worker-uid'").first() as any)?.n)).toBe(0);
    });

    it('claims a Delegate session for a valid PIN in Delegate-scoped login', async () => {
      const db = await armD1();
      const delegatePin = '24681357';
      await db.prepare('INSERT INTO delegates (id, name, phone, status, updatedAt) VALUES (?, ?, ?, ?, ?)')
        .bind('qa-delegate', 'QA Delegate', '+201000000002', 'active', Date.now()).run();
      await saveEntityPinD1(db, 'delegates', 'qa-delegate', delegatePin);

      const response = await verifyPin(delegatePin, 'delegate-scoped-session', undefined, undefined, 'valid-worker-token', 'delegate');

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: true, role: 'delegate', accountId: 'qa-delegate', sessionClaimed: true });
      expect(await db.prepare("SELECT role, entityId, isActive FROM sessions WHERE uid = 'worker-uid' AND sessionId = 'delegate-scoped-session'").first())
        .toMatchObject({ role: 'delegate', entityId: 'qa-delegate', isActive: 1 });
    });

    it('returns a successful claim without waiting for limiter reset and logs only safe timing fields', async () => {
      let releaseReset!: () => void;
      const resetGate = new Promise<void>((resolve) => { releaseReset = resolve; });
      const delayedLimiter: PinRateLimiterNamespace = {
        idFromName: (name) => limiter.idFromName(String(name)),
        get: (id) => {
          const base = limiter.get(String(id));
          return {
            fetch: async (input, init) => {
              const command = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
              if (command.action === 'reset') await resetGate;
              return base.fetch(input, init);
            }
          };
        }
      };
      const backgroundTasks: Promise<unknown>[] = [];
      const executionContext = { waitUntil: (promise: Promise<unknown>) => backgroundTasks.push(promise) };
      const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      await armD1();
      const responsePromise = verifyPin(ADMIN_PIN, 'synthetic-delayed-reset-session', { PIN_RATE_LIMITER: delayedLimiter }, executionContext);

      try {
        const outcome = await Promise.race([
          responsePromise.then((response) => ({ response })),
          new Promise<{ timeout: true }>((resolve) => setTimeout(() => resolve({ timeout: true }), 500))
        ]);
        expect('timeout' in outcome).toBe(false);
        if ('timeout' in outcome) return;

        expect(outcome.response.status).toBe(200);
        expect(await outcome.response.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });
        // B1 (2026-12-10): the seeded admin PIN row carries no fingerprint, so
        // the claim ALSO queues the upgrade-on-login task next to the deferred
        // limiter reset. Both stay off the response path.
        expect(backgroundTasks).toHaveLength(2);

        const timingCall = infoSpy.mock.calls.find(([message]) => message === '[Worker Auth] verify-pin timing');
        expect(timingCall).toBeDefined();
        const timing = JSON.stringify(timingCall?.[1] || {});
        expect(timing).toContain('"resetDeferred":true');
        expect(timing).toContain('"fastPath":false');
        expect(timing).toContain('"fastHashUpgradeDeferred":true');
        expect(timing).toContain('"sessionClaimMs"');
        expect(timing).not.toContain(ADMIN_PIN);
        expect(timing).not.toContain('synthetic-delayed-reset-session');
        expect(timing).not.toContain('admin-uid');
      } finally {
        releaseReset();
        await Promise.allSettled(backgroundTasks);
        await responsePromise.catch(() => undefined);
        infoSpy.mockRestore();
      }
    });

    it('supports admin PIN verification and explicit admin session claim', async () => {
      const db = await armD1();
      const verification = await postAuth('/api/auth/verify-admin-pin', { pin: ADMIN_PIN });
      expect(verification.status).toBe(200);
      expect(await verification.json()).toEqual({ valid: true });

      const claim = await postAuth('/api/auth/claim-admin-session', { uid: 'admin-uid', sessionId: 'claimed-session', pin: ADMIN_PIN });
      expect(claim.status).toBe(200);
      expect(await claim.json()).toMatchObject({ success: true, sessionClaimed: true });
      expect(Number((await db.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'claimed-session'").first() as any)?.isActive)).toBe(1);
    });

    it('supports sanitized PIN availability and admin PIN rotation', async () => {
      await armD1();
      const availability = await postAuth('/api/auth/check-pin-availability', { pin: ADMIN_PIN });
      expect(availability.status).toBe(200);
      expect(await availability.json()).toEqual({ taken: true });

      const incorrect = await postAuth('/api/admin/update-pin', { currentPin: '00000000', newPin: '87654' });
      expect(incorrect.status).toBe(400);
      expect(await incorrect.json()).toMatchObject({ success: false, error: 'CURRENT_PIN_INCORRECT' });

      const rotated = await postAuth('/api/admin/update-pin', { currentPin: ADMIN_PIN, newPin: '87654' });
      expect(rotated.status).toBe(200);
      expect(await rotated.json()).toEqual({ success: true });
    });

    it('rate-limits repeated PIN availability checks before lookup (audit N2: 5/min/IP)', async () => {
      // Audit N2 (Phase 1, 2026-11-06): IP bucket tightened from 30 to 5.
      // Previously 10 calls succeeded before denial; now 5 succeed.
      await armD1();
      const responses: Response[] = [];
      for (let index = 0; index < 5; index += 1) {
        responses.push(await postAuth('/api/auth/check-pin-availability', { pin: String(10_000_000 + index) }));
      }
      const denied = await postAuth('/api/auth/check-pin-availability', { pin: '87654321' });

      expect(responses.every((response) => response.status === 200)).toBe(true);
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({ taken: false, error: 'RATE_LIMIT_EXCEEDED' });
    });

  });
});

describe('Worker Durable Object system-config version board (perf plan 2026-11-21)', () => {
  const boardUrl = `https://pin-rate-limiter/${SYSTEM_CONFIG_VERSION_BUCKET}`;

  const command = async (ns: MemoryNamespace, action: 'config_version_get' | 'config_version_bump') => {
    const res = await ns.get(SYSTEM_CONFIG_VERSION_BUCKET).fetch(boardUrl, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    expect(res.status).toBe(200);
    return (await res.json() as { version: number }).version;
  };

  it('starts at version 0 and bumps monotonically on the fixed board instance', async () => {
    const ns = new MemoryNamespace();
    expect(await command(ns, 'config_version_get')).toBe(0);
    expect(await command(ns, 'config_version_bump')).toBe(1);
    expect(await command(ns, 'config_version_bump')).toBe(2);
    expect(await command(ns, 'config_version_get')).toBe(2);
  });

  it('keeps the version board isolated from per-bucket rate-limit records', async () => {
    const ns = new MemoryNamespace();
    // Rate-limit activity on its own bucket must not move the version...
    const limiterUrl = `https://pin-rate-limiter/${'a'.repeat(64)}`;
    await ns.get('a'.repeat(64)).fetch(limiterUrl, {
      method: 'POST',
      body: JSON.stringify({ action: 'check' }),
    });
    expect(await command(ns, 'config_version_get')).toBe(0);
    // ...and bumping the version must not touch the limiter's budget: the
    // bucket has now seen exactly TWO checks (one before the bump, one
    // after) → remaining = 10 - 2 = 8. A reset or shared storage would show 9.
    await command(ns, 'config_version_bump');
    const res = await ns.get('a'.repeat(64)).fetch(limiterUrl, {
      method: 'POST',
      body: JSON.stringify({ action: 'check' }),
    });
    expect(await res.json()).toMatchObject({ allowed: true, remaining: 8 });
  });

  it('still rejects non-hex buckets and malformed commands exactly as before', async () => {
    const ns = new MemoryNamespace();
    const badBucket = await ns.get('not-hex').fetch('https://pin-rate-limiter/not-hex', {
      method: 'POST',
      body: JSON.stringify({ action: 'check' }),
    });
    expect(await badBucket.json()).toMatchObject({ success: false, error: 'INVALID_BUCKET' });

    const badCommand = await ns.get(SYSTEM_CONFIG_VERSION_BUCKET).fetch(boardUrl, {
      method: 'POST',
      body: JSON.stringify({ action: 'explode' }),
    });
    expect(await badCommand.json()).toMatchObject({ success: false, error: 'INVALID_COMMAND' });
  });
});
