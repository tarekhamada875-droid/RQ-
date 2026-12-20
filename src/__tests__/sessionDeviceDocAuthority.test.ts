/**
 * Device-doc authority — regression tests for the 2026-11-13 incident.
 *
 * Incident: the owner was repeatedly force-logged-out with
 * 'تم تسجيل خروجك من جهاز آخر' (SESSION_REVOKED) while using the app,
 * with no other device involved. Their device's session doc
 * (garage_sessions/{uid}/sessions/{sid}) was active and fresh — the device
 * had done nothing wrong — but the entity doc's shared activeSessionIds
 * array had lost the entry. Several writers update that shared array
 * non-transactionally (release / revoke / validate-revocation paths, the
 * invalidate-all batch, the PIN-change reset), and the pre-#737 cap evicted
 * insertion-order-oldest entries. Because EVERY authenticated API call
 * required hasActiveSession(entityDoc) to pass, any single lost update on
 * that cosmetic array hardened into a full logout, and
 * /api/auth/validate-or-refresh-session then PERMANENTLY deactivated the
 * blameless device doc (amplification).
 *
 * Contract pinned here:
 *   1. Auth lives in the device session doc + session_index (both
 *      Worker-written, per-device, no shared-doc contention). The entity
 *      marker is bookkeeping only and MUST NOT gate authentication.
 *   2. A missing/absent entity marker never 401s a device whose session doc
 *      is active and fresh, and never deactivates that device doc.
 *   3. Real revocation still wins: a deactivated device doc, a deleted
 *      entity, or an idle-expired session all still 401.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { hashSessionId } from '../../server/auth/sessionMarkers';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { upsertSession, upsertSessionIndex } from '../../server/db/repos/sessions';

const d1State: D1BackendTestState = { db: null };

import { api } from '../../server/api';
import { __resetAllAuthCachesForTests } from '../../server/authCache';

installWorkerTestSessionHeaders(api as any, d1State);
installD1BackendEnv(api as any, d1State);

const GARAGE_UID = 'garage-uid-garage-a';
const GARAGE_ID = 'garage-a';
const SESSION_A = 'device-a';

// Batch 9: validate-or-refresh-session is D1-only. This test arms D1 with
// the same live-device state (sessions + session_index + entity row) so the
// D1 route can serve the request.
async function armD1ForValidateOrRefresh(): Promise<void> {
  const db = createTestD1();
  const now = Date.now();
  await insertGarage(db, { id: GARAGE_ID, name: 'Garage Alpha', status: 'active', createdAt: now, updatedAt: now });
  await upsertSession(db, {
    role: 'garage', uid: GARAGE_UID, sessionId: SESSION_A, entityId: GARAGE_ID, garageId: GARAGE_ID,
    isActive: true, lastActive: now, createdAt: now, updatedAt: now
  });
  await upsertSessionIndex(db, {
    id: hashSessionId(`${GARAGE_UID}:${SESSION_A}`),
    uid: GARAGE_UID,
    sessionHash: hashSessionId(SESSION_A),
    role: 'garage',
    entityCollection: 'garages',
    entityId: GARAGE_ID,
    garageId: GARAGE_ID,
    isActive: true,
    lastActive: now,
    updatedAt: now
  });
  d1State.db = db;
}

async function garageRequest(path: string, init: RequestInit = {}): Promise<Response> {
  return api.fetch(new Request(`http://localhost${path}`, {
    ...init,
    headers: {
      authorization: 'Bearer valid-garage-token-garage-a',
      'x-session-id': SESSION_A,
      'content-type': 'application/json',
      ...(init.headers || {})
    }
  }), {});
}

// Batch 11: the auth middleware is D1-only — arm a fresh D1 per test with the
// garage entity row; individual tests seed their own session rows.
async function armD1(): Promise<void> {
  const db = createTestD1();
  await insertGarage(db, { id: GARAGE_ID, name: 'Garage Alpha', createdAt: Date.now(), updatedAt: Date.now() });
  d1State.db = db;
}

async function seedD1Session(opts: { sessionId: string; isActive?: boolean; lastActive?: number }): Promise<void> {
  const db = d1State.db!;
  const now = opts.lastActive ?? Date.now();
  await upsertSession(db, {
    role: 'garage', uid: GARAGE_UID, sessionId: opts.sessionId, entityId: GARAGE_ID, garageId: GARAGE_ID,
    isActive: opts.isActive ?? true, lastActive: now, createdAt: now, updatedAt: now
  });
  await upsertSessionIndex(db, {
    id: hashSessionId(`${GARAGE_UID}:${opts.sessionId}`),
    uid: GARAGE_UID,
    sessionHash: hashSessionId(opts.sessionId),
    role: 'garage',
    entityCollection: 'garages',
    entityId: GARAGE_ID,
    garageId: GARAGE_ID,
    isActive: opts.isActive ?? true,
    lastActive: now,
    updatedAt: now
  });
}

describe('device-doc session authority (2026-11-13 incident)', () => {
  beforeEach(async () => {
    await armD1();
    __resetAllAuthCachesForTests();
  });

  it('authenticates a live device whose entity marker was lost by another writer', async () => {
    // D1 entities carry no shared marker array at all, so the incident state
    // (marker missing) is the constant condition; the device session row is
    // the auth record.
    await seedD1Session({ sessionId: SESSION_A });
    const response = await garageRequest('/api/system-config');
    expect(response.status).toBe(200);
  });

  it('does not deactivate a live device doc during validate-or-refresh when the entity marker is missing', async () => {
    await armD1ForValidateOrRefresh();
    const response = await garageRequest('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      body: JSON.stringify({ uid: GARAGE_UID, sessionId: SESSION_A, role: 'garage', entityId: GARAGE_ID })
    });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.valid).toBe(true);
    const deviceRow = await d1State.db!.prepare('SELECT isActive FROM sessions WHERE uid = ? AND sessionId = ?')
      .bind(GARAGE_UID, SESSION_A).first() as any;
    expect(Number(deviceRow?.isActive)).toBe(1);
  });

  it('still rejects a genuinely revoked (deactivated) device doc', async () => {
    await seedD1Session({ sessionId: SESSION_A, isActive: false });
    const response = await garageRequest('/api/system-config');
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_REVOKED' });
  });

  it('still rejects the device when the entity was deleted', async () => {
    await seedD1Session({ sessionId: SESSION_A });
    await d1State.db!.prepare('DELETE FROM garages WHERE id = ?').bind(GARAGE_ID).run();
    const response = await garageRequest('/api/system-config');
    expect(response.status).toBe(401);
  });

  it('still reports expiry (not revocation) for an idle-expired device doc', async () => {
    const stale = Date.now() - 25 * 60 * 60 * 1000;
    await seedD1Session({ sessionId: SESSION_A, lastActive: stale });
    const response = await garageRequest('/api/system-config');
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ success: false, error: 'SESSION_EXPIRED' });
  });

  it('keeps live device sessions active when the admin changes the entity PIN', async () => {
    // C2 (owner decision 2026-11-29: one PIN may be live on several devices):
    // a PIN change no longer kicks live devices. The old sweep deactivated
    // every matching device doc via the session_index; the kick machinery is
    // gone. New logins need the NEW PIN; existing sessions stay bounded by the
    // 24h idle expiry and remain revocable per device
    // (DELETE /api/auth/sessions/:key) or fleet-wide (invalidate-all-sessions).
    // Firebase erasure PR 2 batch 7: update-pin is D1-only — arm D1, mirror
    // the admin and device sessions as D1 rows, and pin the no-kick contract
    // against the D1 session tables.
    const db = createTestD1();
    d1State.db = db;
    await insertGarage(db, { id: GARAGE_ID, name: 'Garage Alpha', createdAt: Date.now(), updatedAt: Date.now() });
    const now = Date.now();
    await upsertSession(db, { role: 'admin', uid: 'admin-uid', sessionId: 'admin-session', entityId: 'auth_pin', garageId: null, isActive: true, lastActive: now, createdAt: now, updatedAt: now });
    await upsertSessionIndex(db, { id: hashSessionId('admin-uid:admin-session'), uid: 'admin-uid', sessionHash: hashSessionId('admin-session'), role: 'admin', entityCollection: 'admin_settings', entityId: 'auth_pin', garageId: null, isActive: true, lastActive: now, updatedAt: now });
    await db.prepare('INSERT OR IGNORE INTO admin_settings (id, updatedAt) VALUES (?, ?)').bind('auth_pin', now).run();
    await upsertSession(db, { role: 'garage', uid: GARAGE_UID, sessionId: SESSION_A, entityId: GARAGE_ID, garageId: GARAGE_ID, isActive: true, lastActive: now, createdAt: now, updatedAt: now });
    await upsertSessionIndex(db, { id: hashSessionId(`${GARAGE_UID}:${SESSION_A}`), uid: GARAGE_UID, sessionHash: hashSessionId(SESSION_A), role: 'garage', entityCollection: 'garages', entityId: GARAGE_ID, garageId: GARAGE_ID, isActive: true, lastActive: now, updatedAt: now });

    const response = await api.fetch(new Request('http://localhost/api/people/update-pin', {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-admin-token',
        'x-session-id': 'admin-session',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ entityType: 'garages', entityId: GARAGE_ID, newPin: '55555' })
    }), { DB: db });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
    // The live device under the OLD PIN stays active — no kick anywhere.
    const deviceRow = await db.prepare('SELECT isActive FROM sessions WHERE sessionId = ?').bind(SESSION_A).first() as any;
    expect(Number(deviceRow?.isActive)).toBe(1);
    const adminRow = await db.prepare('SELECT isActive FROM sessions WHERE sessionId = ?').bind('admin-session').first() as any;
    expect(Number(adminRow?.isActive)).toBe(1);
    d1State.db = null;
  });
});
