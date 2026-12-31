import { beforeEach, describe, expect, it } from 'vitest';
import { PinRateLimiterDurableObject, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { saveEntityPinD1 } from '../../server/db/writePort/pinRepo';
import { insertGarage } from '../../server/db/repos/garages';
import { upsertSession, upsertSessionIndex } from '../../server/db/repos/sessions';
import { hashSessionId } from '../../server/auth/sessionMarkers';
import { SESSION_TOKEN_TTL_MS, mintSessionToken } from '../../server/sessionTokens';

const TOKEN_SECRET = 'integration-test-secret-long-enough-32ch';

import { api } from '../../server/api';

const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);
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
const ADMIN_PIN = '12345678';

// Batch 9: the PIN + session routes are D1-only, so every test arms D1 and
// seeds the admin pin there.
async function armD1() {
  const db = createTestD1();
  await saveEntityPinD1(db, 'admin_settings', 'auth_pin', ADMIN_PIN);
  d1State.db = db;
  return db;
}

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
  beforeEach(async () => {
    limiter.clear();
    d1State.db = null;
    delete process.env.SESSION_TOKEN_SECRET;
    await armD1();
  });

  it('mints a session token on successful PIN login and records its expiry on the device row', async () => {
    const db = d1State.db!;
    const response = await loginRequest('device-mint-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(typeof body.sessionToken).toBe('string');
    expect(body.sessionToken.split('.')).toHaveLength(2);
    expect(body.sessionTokenExpiresAt).toBeGreaterThan(Date.now());

    const deviceRow = await db.prepare("SELECT isActive, sessionTokenExpiresAt FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'device-mint-1'").first() as any;
    expect(Number(deviceRow?.isActive)).toBe(1);
    expect(Math.abs(Number(deviceRow?.sessionTokenExpiresAt) - body.sessionTokenExpiresAt)).toBeLessThan(1000);
  });

  it('accepts a minted token as the sole credential — device-doc session resolution runs', async () => {
    const login = await loginRequest('device-valid-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionToken } = await login.json();

    const response = await requestWithToken(sessionToken);
    expect(response.status).toBe(200);
    const config = await response.json();
    expect(config.success).not.toBe(false);

    // The resolved user came from the D1 session row written at login —
    // the token alone never grants anything the session row does not
    // confirm.
    const deviceRow = await d1State.db!.prepare("SELECT isActive FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'device-valid-1'").first() as any;
    expect(Number(deviceRow?.isActive)).toBe(1);
  });

  it('rejects a tampered token with INVALID_TOKEN and never falls through to legacy auth', async () => {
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

  it('accepts an expired garage token through its active D1 session', async () => {
    const db = d1State.db!;
    const now = Date.now();
    const sessionId = 'garage-expired-token';
    await insertGarage(db, { id: 'garage-expired', name: 'Garage Expired', status: 'active', createdAt: now, updatedAt: now });
    await upsertSession(db, {
      role: 'garage', uid: 'garage-uid', sessionId, entityId: 'garage-expired', garageId: 'garage-expired',
      isActive: true, lastActive: now, createdAt: now, updatedAt: now,
    });
    await upsertSessionIndex(db, {
      id: hashSessionId(`garage-uid:${sessionId}`), uid: 'garage-uid', sessionHash: hashSessionId(sessionId),
      role: 'garage', entityCollection: 'garages', entityId: 'garage-expired', garageId: 'garage-expired',
      isActive: true, lastActive: now, updatedAt: now,
    });
    const token = await mintSessionToken(
      { uid: 'garage-uid', role: 'garage', garageId: 'garage-expired', deviceId: sessionId },
      TOKEN_SECRET,
      -1000,
    );

    const response = await requestWithToken(token!, '/api/system-config', { 'x-session-id': sessionId });
    expect(response.status).toBe(200);
  });

  it('rejects a token whose session row has been revoked', async () => {
    const db = d1State.db!;
    const login = await loginRequest('device-revoked-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionToken } = await login.json();

    await db.prepare("UPDATE sessions SET isActive = 0 WHERE uid = 'admin-uid' AND sessionId = 'device-revoked-1'").run();
    await db.prepare('UPDATE session_index SET isActive = 0 WHERE uid = ? AND sessionHash = ?')
      .bind('admin-uid', hashSessionId('device-revoked-1')).run();

    const response = await requestWithToken(sessionToken);
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe('SESSION_REVOKED');
  });

  it('rejects a token whose idle window has lapsed (24h session rule still applies)', async () => {
    const db = d1State.db!;
    const login = await loginRequest('device-stale-1', { SESSION_TOKEN_SECRET: TOKEN_SECRET });
    const { sessionToken } = await login.json();

    const staleMs = Date.now() - 25 * 60 * 60 * 1000;
    await db.prepare("UPDATE sessions SET lastActive = ? WHERE uid = 'admin-uid' AND sessionId = 'device-stale-1'").bind(staleMs).run();
    await db.prepare('UPDATE session_index SET lastActive = ? WHERE uid = ? AND sessionHash = ?')
      .bind(staleMs, 'admin-uid', hashSessionId('device-stale-1')).run();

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
      body: JSON.stringify({ pin: ADMIN_PIN, sessionId: 'device-nosecret-1' })
    }), { PIN_RATE_LIMITER: limiter });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' });
    const deviceRow = await d1State.db!.prepare("SELECT sessionTokenExpiresAt FROM sessions WHERE uid = 'admin-uid' AND sessionId = 'device-nosecret-1'").first() as any;
    expect(deviceRow?.sessionTokenExpiresAt ?? null).toBeNull();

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
