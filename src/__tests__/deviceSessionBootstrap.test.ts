import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PinRateLimiterDurableObject, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { MockFirestore, mockAdminAuth } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { saveEntityPinD1 } from '../../server/db/writePort/pinRepo';
import { SESSION_TOKEN_TTL_MS } from '../../server/sessionTokens';

const mockDb = new MockFirestore();
const TOKEN_SECRET = 'device-bootstrap-test-secret-long-enough-32ch';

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

const d1State: D1BackendTestState = { db: null };
installD1BackendEnv(api as any, d1State);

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

const limiter = new MemoryNamespace();

function bootstrapRequest(sessionId: string | null, env: Record<string, unknown>) {
  return api.fetch(new Request('http://localhost/api/auth/device-session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(sessionId === null ? {} : { sessionId }),
  }), { PIN_RATE_LIMITER: limiter, ...env });
}

function requestWithToken(token: string, path: string, extraHeaders: Record<string, string> = {}, env: Record<string, unknown> = {}) {
  return api.fetch(new Request(`http://localhost${path}`, {
    method: path === '/api/auth/verify-pin' ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extraHeaders },
    body: path === '/api/auth/verify-pin' ? JSON.stringify({ pin: '12345678', sessionId: 'bootstrap-device-1' }) : undefined,
  }), { PIN_RATE_LIMITER: limiter, ...env });
}

describe('Device session bootstrap (Phase 1 PR 2)', () => {
  beforeEach(async () => {
    mockDb.clear();
    limiter.clear();
    d1State.db = null;
    // Batch 9: verify-pin is D1-only, so the admin pin is seeded in D1.
    const db = createTestD1();
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678');
    d1State.db = db;
  });

  it('mints an inert worker-role token: w_ uid, two segments, 30-day backstop', async () => {
    const response = await bootstrapRequest('bootstrap-device-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.sessionId).toBe('bootstrap-device-1');
    expect(body.uid).toMatch(/^w_[0-9a-f]{24}$/);
    expect(body.token.split('.')).toHaveLength(2);
    expect(body.expiresAt - Date.now()).toBeGreaterThan(SESSION_TOKEN_TTL_MS - 60_000);
  });

  it('reaches verify-pin with the bootstrap token alone (the only protected route it can use)', async () => {
    const bootstrap = await bootstrapRequest('bootstrap-device-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { token } = await bootstrap.json();

    const response = await requestWithToken(token, '/api/auth/verify-pin', { 'cf-connecting-ip': '198.51.100.30' }, { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
  });

  it('cannot reach any data route: no device doc exists for the bootstrap credential', async () => {
    const bootstrap = await bootstrapRequest('bootstrap-device-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { token } = await bootstrap.json();

    const response = await requestWithToken(token, '/api/system-config', {}, { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error).toBe('SESSION_REVOKED');
    expect(mockDb.records.get('admin_sessions/w_x/sessions/bootstrap-device-1')).toBeUndefined();
  });

  it('rejects a missing sessionId', async () => {
    const response = await bootstrapRequest(null, { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('SESSION_ID_REQUIRED');
  });

  it('rejects a malformed sessionId', async () => {
    const response = await bootstrapRequest('bad session id!', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('INVALID_SESSION_ID');
  });

  it('returns 503 SESSION_TOKEN_SECRET_MISSING when the secret is not configured', async () => {
    const response = await bootstrapRequest('bootstrap-device-1', {});
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe('SESSION_TOKEN_SECRET_MISSING');
  });
});
