/**
 * Fast-PIN login (B1, owner-approved 2026-12-10).
 *
 * Login used to cost ~2x scryptSync(N=16384) per attempt on a cold isolate
 * (~200ms CPU): the lookup hash plus the unique-salt verification. The fast
 * path stores a secret-keyed HMAC fingerprint (pinFastHash) next to the
 * scrypt hash at PIN-set time, matches on it first (indexed, microseconds),
 * falls back to the scrypt path for legacy rows, and upgrades those rows on
 * their first successful login.
 *
 * These tests pin the contract:
 *   * fingerprint-at-set, fast login, and zero-scrypt success
 *   * legacy rows keep logging in (scrypt fallback) and self-upgrade
 *   * a re-set PIN never leaves the previous fingerprint alive
 *   * a rotated secret degrades to the legacy path, never a lockout
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PinRateLimiterDurableObject, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { MockFirestore, installDefaultWorkerTestSessionHeaders, WORKER_TEST_SESSION_TOKEN_SECRET } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { saveEntityPinD1 } from '../../server/db/writePort/pinRepo';
import { computePinFastHash, verifyPinFastHashMatch } from '../../server/pinCrypto';
import { getSessionTokenSecret } from '../../server/sessionTokens';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

import { api } from '../../server/api';
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

// Minimal in-memory rate-limiter binding (verify-pin fails closed without
// one). Same shape as the harness in workerSessionRoutes.test.ts.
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

const SECRET = WORKER_TEST_SESSION_TOKEN_SECRET;
// Fresh limiter binding per call — attempts in one test must never leak into
// another test's counters.
const fastEnv = () => ({ PIN_RATE_LIMITER: new MemoryNamespace(), SESSION_TOKEN_SECRET: SECRET });

const login = (pin: string, sessionId: string, env: Record<string, unknown> = fastEnv()) =>
  api.fetch(new Request('http://localhost/api/auth/verify-pin', {
    method: 'POST',
    headers: { authorization: 'Bearer valid-admin-token', 'content-type': 'application/json' },
    body: JSON.stringify({ pin, sessionId })
  }), env);

const storedFastHash = async (db: NonNullable<D1BackendTestState['db']>, pinDocId: string) =>
  ((await db.prepare('SELECT pinFastHash FROM private_pins WHERE id = ?').bind(pinDocId).first() as any)?.pinFastHash ?? null);

describe('computePinFastHash / verifyPinFastHashMatch', () => {
  it('is deterministic for the same (pin, secret) and keyed by the secret', () => {
    expect(computePinFastHash('12345', SECRET)).toBe(computePinFastHash('12345', SECRET));
    expect(computePinFastHash('12345', SECRET)).toMatch(/^[0-9a-f]{64}$/);
    expect(computePinFastHash('12345', SECRET)).not.toBe(computePinFastHash('12345', `${SECRET}-rotated`));
    expect(computePinFastHash('12345', SECRET)).not.toBe(computePinFastHash('12346', SECRET));
  });

  it('returns empty (never a hash) on missing pin or secret', () => {
    expect(computePinFastHash('', SECRET)).toBe('');
    expect(computePinFastHash('12345', '')).toBe('');
    expect(verifyPinFastHashMatch('12345', computePinFastHash('12345', SECRET), '')).toBe(false);
  });

  it('the degradation trigger: a missing or short secret yields no fast hash at all', () => {
    // When getSessionTokenSecret returns null the route skips the fast path
    // entirely and behaves exactly like the pre-B1 scrypt flow — rotation or
    // an unset secret degrades to slow logins, never a lockout. (The route
    // harness cannot exercise this live: installDefaultWorkerTestSessionHeaders
    // injects a secret into every recognized request.)
    expect(getSessionTokenSecret({})).toBeNull();
    expect(getSessionTokenSecret({ SESSION_TOKEN_SECRET: 'too-short' })).toBeNull();
    expect(getSessionTokenSecret({ SESSION_TOKEN_SECRET: SECRET })).toBe(SECRET);
  });

  it('matches the stored fingerprint and rejects wrong pins and garbage values', () => {
    const fingerprint = computePinFastHash('12345', SECRET);
    expect(verifyPinFastHashMatch('12345', fingerprint, SECRET)).toBe(true);
    expect(verifyPinFastHashMatch('12346', fingerprint, SECRET)).toBe(false);
    expect(verifyPinFastHashMatch('12345', null, SECRET)).toBe(false);
    expect(verifyPinFastHashMatch('12345', undefined, SECRET)).toBe(false);
    expect(verifyPinFastHashMatch('12345', 'not-a-fingerprint', SECRET)).toBe(false);
    expect(verifyPinFastHashMatch('12345', '$scrypt$N=16384,r=8,p=1$ab$cd', SECRET)).toBe(false);
  });
});

describe('saveEntityPinD1 fingerprinting', () => {
  beforeEach(async () => {
    d1State.db = await createTestD1();
  });

  it('stores the fingerprint when a secret is provided, NULL without one', async () => {
    const db = d1State.db!;
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678', SECRET);
    expect(await storedFastHash(db, 'auth_pin')).toBe(computePinFastHash('12345678', SECRET));

    await saveEntityPinD1(db, 'delegates', 'del-1', '11111');
    expect(await storedFastHash(db, 'del-1')).toBeNull();
  });

  it('a re-set PIN always overwrites the fingerprint — the old PIN can never keep logging in', async () => {
    const db = d1State.db!;
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678', SECRET);
    // Rotate to a new PIN with a DIFFERENT secret (worst case: rotation too).
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '87654321', `${SECRET}-rotated`);
    const fingerprint = await storedFastHash(db, 'auth_pin');
    expect(fingerprint).toBe(computePinFastHash('87654321', `${SECRET}-rotated`));
    expect(fingerprint).not.toBe(computePinFastHash('12345678', SECRET));
    // And even a re-set WITHOUT a secret clears the column instead of
    // leaving a stale fingerprint for a PIN that no longer exists.
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '13579');
    expect(await storedFastHash(db, 'auth_pin')).toBeNull();
  });
});

describe('verify-pin fast path and legacy fallback', () => {
  beforeEach(async () => {
    d1State.db = await createTestD1();
  });

  it('a fingerprinted admin PIN logs in through the fast path with zero scrypt', async () => {
    const db = d1State.db!;
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678', SECRET);
    const response = await login('12345678', 'device-fast-1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });
    // The fingerprint at rest is exactly the secret-keyed HMAC of the PIN.
    expect(await storedFastHash(db, 'auth_pin')).toBe(computePinFastHash('12345678', SECRET));
  });

  it('a fingerprinted garage PIN logs in with role garage — the collection fast query', async () => {
    const db = d1State.db!;
    await insertGarage(db, { id: 'garage-fast-1', name: 'جراج سريع', status: 'approved' });
    await saveEntityPinD1(db, 'garages', 'garage-fast-1', '52841', SECRET);
    const response = await login('52841', 'device-fast-g1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, role: 'garage', accountId: 'garage-fast-1', sessionClaimed: true });
    expect(await storedFastHash(db, 'garage-fast-1')).toBe(computePinFastHash('52841', SECRET));
  });

  it('a legacy row (no fingerprint) still logs in via scrypt and self-upgrades', async () => {
    const db = d1State.db!;
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678');
    expect(await storedFastHash(db, 'auth_pin')).toBeNull();

    const response = await login('12345678', 'device-legacy-1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });
    // Upgrade-on-login: the next login for this account skips scrypt entirely.
    expect(await storedFastHash(db, 'auth_pin')).toBe(computePinFastHash('12345678', SECRET));

    // And the upgraded row now logs in again without issue.
    const second = await login('12345678', 'device-legacy-2');
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ success: true, role: 'admin' });
  });

  it('a wrong PIN never matches and never upgrades the row', async () => {
    const db = d1State.db!;
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678', SECRET);
    const response = await login('99999', 'device-wrong-1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: false });
    expect(await storedFastHash(db, 'auth_pin')).toBe(computePinFastHash('12345678', SECRET));
  });

  it('after a PIN rotation the old fingerprint is dead — the old PIN cannot log in', async () => {
    const db = d1State.db!;
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678', SECRET);
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '87654321', SECRET);

    const oldPin = await login('12345678', 'device-rot-1');
    expect(await oldPin.json()).toMatchObject({ success: false });

    const newPin = await login('87654321', 'device-rot-2');
    expect(newPin.status).toBe(200);
    expect(await newPin.json()).toMatchObject({ success: true, role: 'admin' });
  });

  it('a stale fingerprint (after a secret rotation) misses, falls back to scrypt, and re-fingerprints', async () => {
    const db = d1State.db!;
    await saveEntityPinD1(db, 'admin_settings', 'auth_pin', '12345678', SECRET);
    // Simulate a SESSION_TOKEN_SECRET rotation: the stored fingerprint was
    // computed with the OLD secret, so it no longer matches the one the
    // route computes with the current secret.
    const stale = computePinFastHash('12345678', `${SECRET}-old-rotation`);
    await db.prepare('UPDATE private_pins SET pinFastHash = ? WHERE id = ?').bind(stale, 'auth_pin').run();

    const response = await login('12345678', 'device-rotated-1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, role: 'admin', sessionClaimed: true });
    // Upgrade-on-login re-fingerprints the row with the current secret, so
    // only that one login was slow — rotation never locks anyone out.
    expect(await storedFastHash(db, 'auth_pin')).toBe(computePinFastHash('12345678', SECRET));
  });
});
