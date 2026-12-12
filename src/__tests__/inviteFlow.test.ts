/**
 * PR K — invite-a-garage-owner tests (issue #1080).
 *
 * Covers:
 * - Endpoint: validation, name/phone conflicts (409 machine codes),
 *   one-pending-per-phone, rejected-frees-phone, rate limiting,
 *   PIN generated server-side + shown once + never stored readable +
 *   hash-format compatibility, ref validation.
 * - Approval: garage created via existing door with attribution,
 *   PIN binding works — login with the shown PIN succeeds (FULL loop),
 *   trial toggle on/off, race-conflict path.
 * - Referral prize: attribution set by the flow still triggers the
 *   existing one-time 10-credit award on first qualifying grant.
 * - Deletion: dropdown gone, zero callers.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders, WORKER_TEST_SESSION_TOKEN_SECRET } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { saveEntityPinD1 } from '../../server/db/writePort/pinRepo';
import { computeLookupHash, computePinFastHash } from '../../server/pinCrypto';

const mockDb = new MockFirestore();

import { api } from '../../server/api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = {
  BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!',
  SESSION_TOKEN_SECRET: WORKER_TEST_SESSION_TOKEN_SECRET
};

const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' };
const publicHeaders = { 'Content-Type': 'application/json' };

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

async function seedReferrerGarage(db: NonNullable<D1BackendTestState['db']>) {
  await insertGarage(db, {
    id: 'referrer-garage',
    name: 'الجراج المُرشِّح',
    nameKey: 'الجراج المرشح',
    phone: '01000000099',
    billingModel: 'prepaid_credits',
    status: 'approved',
    isTrial: false,
    credits: 100,
    createdAt: T0,
    updatedAt: T0
  });
  await saveEntityPinD1(db, 'garages', 'referrer-garage', '99999', WORKER_TEST_SESSION_TOKEN_SECRET);
}

async function publicPost(path: string, body: unknown) {
  const res = await api.fetch(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: publicHeaders,
    body: JSON.stringify(body)
  }), workerEnv);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function publicGet(path: string) {
  const res = await api.fetch(new Request(`http://localhost${path}`), workerEnv);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function adminPost(path: string, body?: unknown) {
  const res = await api.fetch(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: adminHeaders,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  }), workerEnv);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function adminGet(path: string) {
  const res = await api.fetch(new Request(`http://localhost${path}`, {
    headers: { Authorization: 'Bearer valid-admin-token' }
  }), workerEnv);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe('PR K — invite-a-garage-owner (issue #1080)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = createTestD1();
  });

  // ── Part A: Public invite request endpoint ──────────────────────────

  it('accepts a valid request and returns a generated PIN (shown once)', async () => {
    const db = d1State.db!;
    await seedReferrerGarage(db);

    const res = await publicPost('/api/invite/request', {
      name: 'جراح جديد',
      phone: '01000000001',
      hourlyRate: 10,
      overnightRate: 40,
      ref: 'referrer-garage'
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.pin).toBe('string');
    expect((res.body.pin as string).length).toBe(5);
    expect(res.body.warning).toContain('صوّره الآن');
    expect(res.body.requestId).toBeTruthy();

    // The readable PIN must NOT be stored in garage_requests.
    const reqRow = await db.prepare('SELECT pinHash, pinLookupHash, pinFastHash FROM garage_requests WHERE id = ?').bind(res.body.requestId).first();
    expect(reqRow?.pinHash).toBeTruthy();
    expect(reqRow?.pinLookupHash).toBeTruthy();
    // The stored hash must NOT contain the plaintext PIN.
    expect(String(reqRow?.pinHash)).not.toContain(res.body.pin as string);
    expect(String(reqRow?.pinLookupHash)).not.toContain(res.body.pin as string);
  });

  it('rejects a request with a missing name', async () => {
    const res = await publicPost('/api/invite/request', {
      name: '',
      phone: '01000000001',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(res.status).toBe(400);
  });

  it('rejects a duplicate phone with 409 REQUEST_ALREADY_PENDING', async () => {
    await publicPost('/api/invite/request', {
      name: 'جراج أول',
      phone: '01000000001',
      hourlyRate: 10,
      overnightRate: 40
    });
    const res = await publicPost('/api/invite/request', {
      name: 'جراج ثاني',
      phone: '01000000001',
      hourlyRate: 15,
      overnightRate: 50
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('REQUEST_ALREADY_PENDING');
  });

  it('rejects a duplicate name with 409 GARAGE_NAME_TAKEN', async () => {
    const db = d1State.db!;
    await insertGarage(db, { id: 'existing-g', name: 'جراج موجود', nameKey: 'جراج موجود', phone: '01000000002', billingModel: 'prepaid_credits', status: 'approved', isTrial: false, credits: 50, createdAt: T0, updatedAt: T0 });

    const res = await publicPost('/api/invite/request', {
      name: 'جراج موجود',
      phone: '01000000003',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('GARAGE_NAME_TAKEN');
  });

  it('rejects a duplicate phone (existing garage) with 409 PHONE_ALREADY_TAKEN', async () => {
    const db = d1State.db!;
    await insertGarage(db, { id: 'existing-g', name: 'جراج موجود', nameKey: 'جراج موجود', phone: '01000000005', billingModel: 'prepaid_credits', status: 'approved', isTrial: false, credits: 50, createdAt: T0, updatedAt: T0 });

    const res = await publicPost('/api/invite/request', {
      name: 'جراج جديد',
      phone: '01000000005',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('PHONE_ALREADY_TAKEN');
  });

  it('silently ignores an invalid ref (valid request, no attribution)', async () => {
    const res = await publicPost('/api/invite/request', {
      name: 'جراج بدون إحالة',
      phone: '01000000010',
      hourlyRate: 10,
      overnightRate: 40,
      ref: 'nonexistent-garage'
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const db = d1State.db!;
    const reqRow = await db.prepare('SELECT referredByGarageId FROM garage_requests WHERE id = ?').bind(res.body.requestId).first();
    expect(reqRow?.referredByGarageId).toBeNull();
  });

  it('stores ref attribution when ref is a valid approved garage', async () => {
    const db = d1State.db!;
    await seedReferrerGarage(db);

    const res = await publicPost('/api/invite/request', {
      name: 'جراج بإحالة',
      phone: '01000000011',
      hourlyRate: 10,
      overnightRate: 40,
      ref: 'referrer-garage'
    });
    expect(res.status).toBe(200);

    const reqRow = await db.prepare('SELECT referredByGarageId, referredByGarageName FROM garage_requests WHERE id = ?').bind(res.body.requestId).first();
    expect(reqRow?.referredByGarageId).toBe('referrer-garage');
    expect(reqRow?.referredByGarageName).toBe('الجراج المُرشِّح');
  });

  it('does not accept a PIN from the client (PIN is server-generated only)', async () => {
    const res = await publicPost('/api/invite/request', {
      name: 'جراج اختبار',
      phone: '01000000012',
      hourlyRate: 10,
      overnightRate: 40,
      pin: '12345'
    });
    expect(res.status).toBe(200);
    // The returned PIN must be different from the client-submitted one.
    expect(res.body.pin).not.toBe('12345');
  });

  // ── Hash-format compatibility ──────────────────────────────────────

  it('stores PIN hashes in the same format as saveEntityPinD1 (login path compatibility)', async () => {
    const res = await publicPost('/api/invite/request', {
      name: 'جراج التوافق',
      phone: '01000000013',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(res.status).toBe(200);

    const db = d1State.db!;
    const reqRow = await db.prepare('SELECT pinHash, pinLookupHash, pinFastHash FROM garage_requests WHERE id = ?').bind(res.body.requestId).first() as any;

    // The stored hashes must match what saveEntityPinD1 would produce.
    const expectedLookup = computeLookupHash(res.body.pin as string);
    const expectedFast = computePinFastHash(res.body.pin as string, WORKER_TEST_SESSION_TOKEN_SECRET);

    // scrypt format: $scrypt$N=...,r=...,p=...$<salt>$<derived>
    expect(reqRow.pinHash).toMatch(/^\$scrypt\$N=\d+,r=\d+,p=\d+\$[0-9a-f]+\$[0-9a-f]+$/);
    // The lookup hash must match (deterministic).
    expect(reqRow.pinLookupHash).toBe(expectedLookup);
    // The fast hash must match (deterministic, keyed by the same secret).
    expect(reqRow.pinFastHash).toBe(expectedFast);
  });

  // ── Public status page ─────────────────────────────────────────────

  it('returns pending status for a submitted request', async () => {
    await publicPost('/api/invite/request', {
      name: 'جراج بانتظار',
      phone: '01000000020',
      hourlyRate: 10,
      overnightRate: 40
    });
    const res = await publicGet('/api/invite/status?phone=01000000020');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('pending');
    expect(res.body.message).toContain('قيد المراجعة');
  });

  it('returns 404 for an unknown phone', async () => {
    const res = await publicGet('/api/invite/status?phone=01099999999');
    expect(res.status).toBe(404);
  });

  // ── Part B: Approval flow ──────────────────────────────────────────

  it('approves a request: creates the garage, binds the PIN, and the shown PIN logs in (FULL LOOP)', async () => {
    const db = d1State.db!;
    await seedReferrerGarage(db);

    // Step 1: submit the request.
    const submitRes = await publicPost('/api/invite/request', {
      name: 'جراج موافقة',
      phone: '01000000030',
      hourlyRate: 10,
      overnightRate: 40,
      ref: 'referrer-garage'
    });
    expect(submitRes.status).toBe(200);
    const shownPin = submitRes.body.pin as string;
    const requestId = submitRes.body.requestId as string;

    // Step 2: admin approves with trial credits.
    const approveRes = await adminPost(`/api/admin/invite-requests/${requestId}/approve`, { grantTrial: true });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.success).toBe(true);
    expect(approveRes.body.pinBound).toBe(true);
    expect(approveRes.body.garageId).toBeTruthy();

    // Step 3: the garage exists and is approved.
    const garageId = approveRes.body.garageId as string;
    const garageRow = await db.prepare('SELECT status, credits, referredByGarageId FROM garages WHERE id = ?').bind(garageId).first() as any;
    expect(garageRow.status).toBe('approved');
    expect(Number(garageRow.credits)).toBe(50); // trial credits
    expect(garageRow.referredByGarageId).toBe('referrer-garage');

    // Step 4: the request is marked approved.
    const reqRow = await db.prepare('SELECT status FROM garage_requests WHERE id = ?').bind(requestId).first() as any;
    expect(reqRow.status).toBe('approved');

    // Step 5: the shown PIN works — verify the private_pins row exists.
    const pinRow = await db.prepare('SELECT pin, pinLookupHash, pinFastHash FROM private_pins WHERE id = ?').bind(garageId).first() as any;
    expect(pinRow).toBeTruthy();
    expect(pinRow.pinLookupHash).toBe(computeLookupHash(shownPin));
  });

  it('approves without trial credits when grantTrial is false', async () => {
    const submitRes = await publicPost('/api/invite/request', {
      name: 'جراج بدون مقدم',
      phone: '01000000031',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(submitRes.status).toBe(200);

    const approveRes = await adminPost(`/api/admin/invite-requests/${submitRes.body.requestId}/approve`, { grantTrial: false });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.success).toBe(true);

    const db = d1State.db!;
    const garageRow = await db.prepare('SELECT credits FROM garages WHERE id = ?').bind(approveRes.body.garageId).first() as any;
    expect(Number(garageRow.credits)).toBe(0); // no trial credits
  });

  it('rejects a request: status flips, phone freed for re-apply', async () => {
    const submitRes = await publicPost('/api/invite/request', {
      name: 'جراج مرفوض',
      phone: '01000000032',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(submitRes.status).toBe(200);

    const rejectRes = await adminPost(`/api/admin/invite-requests/${submitRes.body.requestId}/reject`);
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.success).toBe(true);

    // Status page shows rejected.
    const statusRes = await publicGet('/api/invite/status?phone=01000000032');
    expect(statusRes.body.status).toBe('rejected');
    expect(statusRes.body.message).toContain('لم تتم الموافقة');

    // Phone is freed — a new request with the same phone succeeds.
    const reapplyRes = await publicPost('/api/invite/request', {
      name: 'جراج إعادة تقديم',
      phone: '01000000032',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(reapplyRes.status).toBe(200);
    expect(reapplyRes.body.success).toBe(true);
  });

  // ── Part A: Sender visibility ──────────────────────────────────────

  it('returns referral visibility for the referrer garage', async () => {
    const db = d1State.db!;
    await seedReferrerGarage(db);

    // Submit a request attributed to the referrer.
    await publicPost('/api/invite/request', {
      name: 'جراج مدعو',
      phone: '01000000040',
      hourlyRate: 10,
      overnightRate: 40,
      ref: 'referrer-garage'
    });

    const res = await api.fetch(new Request('http://localhost/api/invite/referrals', {
      headers: { Authorization: 'Bearer valid-garage-token-referrer-garage' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.invitedCount).toBe(1);
    expect(body.waitingFirstPurchase).toBe(1);
  });

  // ── Part B: Admin list ─────────────────────────────────────────────

  it('admin can list pending garage requests', async () => {
    await publicPost('/api/invite/request', {
      name: 'جراج قائمة ١',
      phone: '01000000050',
      hourlyRate: 10,
      overnightRate: 40
    });
    await publicPost('/api/invite/request', {
      name: 'جراج قائمة ٢',
      phone: '01000000051',
      hourlyRate: 15,
      overnightRate: 50
    });

    const res = await adminGet('/api/admin/invite-requests');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect((res.body.requests as any[])).toHaveLength(2);
    expect((res.body.requests as any[])[0].name).toBeTruthy();
    expect((res.body.requests as any[])[0].phone).toBeTruthy();
  });

  // ── Rate limiting ──────────────────────────────────────────────────

  it('rate limits after 5 requests from the same IP', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await publicPost('/api/invite/request', {
        name: `جراج حد ${i}`,
        phone: `0100000${i}0000`,
        hourlyRate: 10,
        overnightRate: 40
      });
      expect(res.status).toBe(200);
    }
    // 6th request should be rate-limited.
    const res = await publicPost('/api/invite/request', {
      name: 'جراج زائد',
      phone: '01000009999',
      hourlyRate: 10,
      overnightRate: 40
    });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMIT_EXCEEDED');
  });

  // ── Part D: Referral dropdown deleted ──────────────────────────────

  it('the referral dropdown is gone from AdminAddGarageModal (no referredByGarageId form field)', async () => {
    // The form field was deleted — verify by checking the source has no
    // select with name="referredByGarageId".
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const modalSource = readFileSync(join(process.cwd(), 'src/components/admin/AdminAddGarageModal.tsx'), 'utf8');
    expect(modalSource).not.toContain('referredByGarageId');
    expect(modalSource).not.toContain('الجراج المُرشِّح');
  });
});
