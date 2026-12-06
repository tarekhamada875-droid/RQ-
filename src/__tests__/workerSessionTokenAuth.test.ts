import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PinRateLimiterDurableObject, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { hashPinWithUniqueSalt } from '../../server/pinCrypto';
import { MockFirestore, installDefaultWorkerTestSessionHeaders, mockAdminAuth } from '../../server/workerTestFirestore';
import { SESSION_TOKEN_TTL_MS, mintSessionToken } from '../../server/sessionTokens';

const mockDb = new MockFirestore();
const TOKEN_SECRET = 'integration-test-secret-long-enough-32ch';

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

installDefaultWorkerTestSessionHeaders(api as any, mockDb);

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

function loginRequest(sessionId: string, env: Record<string, unknown>) {
  return api.fetch(new Request('http://localhost/api/auth/verify-pin', {
    method: 'POST',
    headers: {
      authorization: 'Bearer valid-admin-token',
      'content-type': 'application/json',
      'cf-connecting-ip': '198.51.100.20'
    },
    body: JSON.stringify({ pin: '12345678', sessionId })
  }), { PIN_RATE_LIMITER: limiter, ...env });
}

function requestWithToken(token: string, path = '/api/system-config', extraHeaders: Record<string, string> = {}) {
  return api.fetch(new Request(`http://localhost${path}`, {
    headers: { authorization: `Bearer ${token}`, ...extraHeaders }
  }), { SESSION_TOKEN_SECRET: TOKEN_SECRET });
}

describe('Worker-issued session tokens (Phase 1 PR 1)', () => {
  beforeEach(() => {
    mockDb.clear();
    limiter.clear();
    mockDb.seed('private_pins/auth_pin', { pin: hashPinWithUniqueSalt('12345678') });
    mockDb.seed('admin_settings/auth_pin', { isActive: true });
    mockDb.seed('system_config/global', { creditRate: 1 });
    delete process.env.SESSION_TOKEN_SECRET;
  });

  it('mints a session token on successful PIN login and records its expiry on the device doc', async () => {
    const response = await loginRequest('device-mint-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(typeof body.sessionToken).toBe('string');
    expect(body.sessionToken.split('.')).toHaveLength(2);
    expect(body.sessionTokenExpiresAt).toBeGreaterThan(Date.now());

    const deviceDoc = mockDb.records.get('admin_sessions/admin-uid/sessions/device-mint-1');
    expect(deviceDoc?.isActive).toBe(true);
    expect(deviceDoc?.sessionTokenExpiresAt).toBeInstanceOf(Date);
    expect(deviceDoc!.sessionTokenExpiresAt.getTime()).toBeCloseTo(body.sessionTokenExpiresAt, -3);
  });

  it('accepts a minted token as the sole credential — device-doc session resolution runs', async () => {
    const login = await loginRequest('device-valid-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionToken } = await login.json();

    const response = await requestWithToken(sessionToken);
    expect(response.status).toBe(200);
    const config = await response.json();
    expect(config.success).not.toBe(false);

    // The resolved user came from the session index/device doc written at
    // login — the token alone never grants anything the session docs do
    // not confirm.
    expect(mockDb.getDocument('admin_sessions/admin-uid/sessions/device-valid-1')?.isActive).toBe(true);
  });

  it('rejects a tampered token with INVALID_TOKEN and never falls through to Firebase', async () => {
    const login = await loginRequest('device-tamper-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionToken } = await login.json();
    const [, signature] = sessionToken.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({
      uid: 'admin-uid', role: 'admin', garageId: null, deviceId: 'device-tamper-1',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600
    })).toString('base64url');

    const response = await requestWithToken(`${forgedPayload}.${signature}`);
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error).toBe('INVALID_TOKEN');
  });

  it('rejects an expired token', async () => {
    const claims = { uid: 'admin-uid', role: 'admin' as const, garageId: null, deviceId: 'device-expired-1' };
    const expired = await mintSessionToken(claims, TOKEN_SECRET, -1000);
    const response = await requestWithToken(expired!);
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('INVALID_TOKEN');
  });

  it('rejects a token whose session doc has been revoked', async () => {
    const login = await loginRequest('device-revoked-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionToken } = await login.json();

    const devicePath = 'admin_sessions/admin-uid/sessions/device-revoked-1';
    const doc = mockDb.records.get(devicePath);
    mockDb.seed(devicePath, { ...doc, isActive: false });

    const response = await requestWithToken(sessionToken);
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('SESSION_REVOKED');
  });

  it('rejects a token whose idle window has lapsed (24h session rule still applies)', async () => {
    const login = await loginRequest('device-stale-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionToken } = await login.json();

    const devicePath = 'admin_sessions/admin-uid/sessions/device-stale-1';
    const doc = mockDb.records.get(devicePath);
    mockDb.seed(devicePath, { ...doc, lastActive: new Date(Date.now() - 25 * 60 * 60 * 1000) });

    const response = await requestWithToken(sessionToken);
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('SESSION_EXPIRED');
  });

  it('fails closed with 503 when the session secret is not configured — login and authenticated reads alike', async () => {
    const response = await api.fetch(new Request('http://localhost/api/auth/verify-pin', {
      method: 'POST',
      headers: {
        authorization: 'Bearer login-bootstrap-token',
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.20'
      },
      body: JSON.stringify({ pin: '12345678', sessionId: 'device-nosecret-1' })
    }), { PIN_RATE_LIMITER: limiter });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' });
    expect(mockDb.records.get('admin_sessions/admin-uid/sessions/device-nosecret-1')?.sessionTokenExpiresAt).toBeUndefined();

    const orphanToken = await mintSessionToken(
      { uid: 'admin-uid', role: 'admin', garageId: null, deviceId: 'device-nosecret-1' },
      TOKEN_SECRET
    );
    const read = await api.fetch(new Request('http://localhost/api/system-config', {
      headers: { authorization: `Bearer ${orphanToken}`, 'x-session-id': 'device-nosecret-1' }
    }), {});
    expect(read.status).toBe(503);
    expect(await read.json()).toMatchObject({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' });
  });

  it('keeps the token TTL at the 30-day backstop regardless of the 24h idle window', async () => {
    const login = await loginRequest('device-ttl-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionTokenExpiresAt } = await login.json();
    expect(sessionTokenExpiresAt - Date.now()).toBeGreaterThan(SESSION_TOKEN_TTL_MS - 60_000);
  });
});
