/**
 * Phase 3 PR 8 — dual-backend parity for the garage deletion engine
 * (claim with resumable lease, bounded client sweep steps, finalize with
 * the audit log and PIN retirement, and the A4 money fence).
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';

const mockDb = new MockFirestore();

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }), delete: () => ({ __op: 'delete' }) },
}));

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };

const fetchAs = (token: string, method: string, path: string, body?: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method,
  headers: {
    Authorization: `Bearer ${token}`,
    ...(body !== undefined ? { 'content-type': 'application/json' } : {})
  },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {})
}), workerEnv);

const stripVolatile = ({ correlationId, timestamp, ...rest }: Record<string, unknown>) => rest;

const adminPost = async (path: string, body?: unknown) => {
  const response = await fetchAs('valid-admin-token', 'POST', path, body);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};
const adminGet = async (path: string) => {
  const response = await fetchAs('valid-admin-token', 'GET', path);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};
const garagePost = async (path: string, body?: unknown) => {
  const response = await fetchAs('valid-garage-token-g1', 'POST', path, body);
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

function seedFirestore() {
  mockDb.seed('garages/g1', {
    name: 'Garage One',
    billingModel: 'prepaid_credits',
    credits: 5,
    totalAdminRevenue: 0
  });
  mockDb.seed('garages/g1/vehicles/v1', { plateNumber: 'TEST1' });
  mockDb.seed('garages/g1/vehicles/v2', { plateNumber: 'TEST2' });
  mockDb.seed('garages/g1/vehicles/v3', { plateNumber: 'TEST3' });
  mockDb.seed('garages/g1/subscribers/sub-1', { plateNumber: 'TEST-SUBSCRIBER' });
  mockDb.seed('garages/g1/events/event-1', { kind: 'check_in' });
  mockDb.seed('activity_logs/log-old', { garageId: 'g1', actionType: 'old' });
  mockDb.seed('credit_ledger/led-1', { garageId: 'g1', kind: 'admin_entered_grant', amount: 600 });
  mockDb.seed('recharge_requests/req-1', { garageId: 'g1' });
  mockDb.seed('garage_sessions/sess-1', { entityId: 'g1' });
  mockDb.seed('private_pins/pin-g1', { entityId: 'g1', entityType: 'garages', pinLookupHash: 'hash-g1' });
  mockDb.seed('private_pins/pin-other', { entityId: 'g1', entityType: 'delegates', pinLookupHash: 'hash-other' });
  mockDb.seed('pin_reservations/res-1', { entityId: 'g1', entityType: 'garages' });
  mockDb.seed('credit_referral_awards/g1', { referredGarageId: 'g1', referrerGarageId: 'g2', amount: 10, status: 'awarded' });
}

async function seedD1(db: NonNullable<D1BackendTestState['db']>) {
  await insertGarage(db, { id: 'g1', name: 'Garage One', billingModel: 'prepaid_credits' });
  await db.prepare('UPDATE garages SET credits = ?, totalAdminRevenue = ? WHERE id = ?').bind(5, 0, 'g1').run();
  for (const [id, plate] of [['v1', 'TEST1'], ['v2', 'TEST2'], ['v3', 'TEST3']] as const) {
    await db.prepare('INSERT INTO vehicles (garageId, id, plateNumber) VALUES (?, ?, ?)').bind('g1', id, plate).run();
  }
  await db.prepare('INSERT INTO subscribers (garageId, id, plateNumber) VALUES (?, ?, ?)').bind('g1', 'sub-1', 'TEST-SUBSCRIBER').run();
  await db.prepare('INSERT INTO events (garageId, id) VALUES (?, ?)').bind('g1', 'event-1').run();
  await db.prepare('INSERT INTO activity_logs (id, garageId, actionType, timestamp) VALUES (?, ?, ?, ?)').bind('log-old', 'g1', 'old', 1700000000000).run();
  await db.prepare('INSERT INTO credit_ledger (id, garageId, kind, amount) VALUES (?, ?, ?, ?)').bind('led-1', 'g1', 'admin_entered_grant', 600).run();
  await db.prepare('INSERT INTO recharge_requests (id, garageId) VALUES (?, ?)').bind('req-1', 'g1').run();
  const now = Date.now();
  await db.prepare(
    'INSERT INTO sessions (role, uid, sessionId, entityId, isActive, lastActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind('garage', 'garage-uid-g1', 'sess-1', 'g1', 1, now, now, now).run();
  await db.prepare('INSERT INTO private_pins (id, pinLookupHash, entityType, entityId) VALUES (?, ?, ?, ?)').bind('pin-g1', 'hash-g1', 'garages', 'g1').run();
  await db.prepare('INSERT INTO private_pins (id, pinLookupHash, entityType, entityId) VALUES (?, ?, ?, ?)').bind('pin-other', 'hash-other', 'delegates', 'g1').run();
  await db.prepare('INSERT INTO pin_reservations (id, lookupHash, entityType, entityId) VALUES (?, ?, ?, ?)').bind('res-1', 'hash-res', 'garages', 'g1').run();
  await db.prepare(
    'INSERT INTO credit_referral_awards (id, referredGarageId, referrerGarageId, amount, status) VALUES (?, ?, ?, ?, ?)'
  ).bind('g1', 'g1', 'g2', 10, 'awarded').run();
}

/** Drive claim → resume-with-same-token → bounded steps → completed. */
async function runDeletionToCompletion() {
  const start = await adminPost('/api/garages/delete', { garageId: 'g1' });
  expect(start.status).toBe(202);
  expect(start.body).toMatchObject({ success: true, garageId: 'g1', status: 'running', phase: 'preparing', processedRecords: 0 });
  expect(typeof start.body.jobToken).toBe('string');

  const resume = await adminPost('/api/garages/delete', { garageId: 'g1' });
  expect(resume.status).toBe(202);
  expect(resume.body.jobToken).toBe(start.body.jobToken);

  const steps: Record<string, unknown>[] = [];
  for (let index = 0; index < 30; index += 1) {
    const step = await adminPost('/api/garages/delete-step', { garageId: 'g1', jobToken: start.body.jobToken });
    expect(step.status).toBe(200);
    steps.push(step.body);
    if (step.body.status === 'completed') return { start: start.body, steps };
    expect(step.body.status).toBe('running');
  }
  throw new Error('Garage deletion did not complete within 30 bounded steps');
}

describe('Phase 3 PR 8 — dual-backend garage deletion parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('completes the full deletion flow identically and sweeps exactly the owned data', async () => {
    seedFirestore();
    const fsRun = await runDeletionToCompletion();
    expect(fsRun.steps.at(-1)).toMatchObject({ success: true, status: 'completed', phase: 'complete' });
    const fsStatus = await adminGet('/api/garages/delete-status?garageId=g1');
    expect(fsStatus.status).toBe(200);

    expect(mockDb.records.has('garages/g1')).toBe(false);
    expect([...mockDb.records.keys()].some((path) => path.startsWith('garages/g1/'))).toBe(false);
    expect(mockDb.records.has('activity_logs/log-old')).toBe(false);
    expect(mockDb.records.has('credit_ledger/led-1')).toBe(false);
    expect(mockDb.records.has('recharge_requests/req-1')).toBe(false);
    expect(mockDb.records.has('garage_sessions/sess-1')).toBe(false);
    expect(mockDb.records.has('private_pins/pin-g1')).toBe(false);
    expect(mockDb.records.has('private_pins/pin-other')).toBe(true);
    expect(mockDb.records.has('pin_reservations/res-1')).toBe(false);
    expect(mockDb.records.has('credit_referral_awards/g1')).toBe(false);
    expect(mockDb.records.get('retired_pins/hash-g1')).toMatchObject({ lookupHash: 'hash-g1', lastEntityType: 'garages' });
    expect(mockDb.records.get('garage_deletion_jobs/g1')?.status).toBe('completed');
    const fsLogs = [...mockDb.records.entries()].filter(([path, data]) => path.startsWith('activity_logs/') && data.garageId === 'g1');
    expect(fsLogs).toHaveLength(1);
    expect(fsLogs[0][1].actionType).toBe('garage_delete');

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Run = await runDeletionToCompletion();
    const d1Status = await adminGet('/api/garages/delete-status?garageId=g1');
    expect(d1Status.status).toBe(fsStatus.status);
    expect(d1Status.body).toEqual(fsStatus.body);
    expect(d1Run.steps).toEqual(fsRun.steps);

    const count = async (sql: string, ...bind: unknown[]) =>
      ((await db.prepare(sql).bind(...bind).all()).results || []).length;
    expect(await count('SELECT id FROM garages WHERE id = ?', 'g1')).toBe(0);
    expect(await count('SELECT id FROM vehicles WHERE garageId = ?', 'g1')).toBe(0);
    expect(await count('SELECT id FROM subscribers WHERE garageId = ?', 'g1')).toBe(0);
    expect(await count('SELECT id FROM events WHERE garageId = ?', 'g1')).toBe(0);
    expect(await count('SELECT id FROM recharge_requests WHERE garageId = ?', 'g1')).toBe(0);
    expect(await count('SELECT id FROM credit_ledger WHERE garageId = ?', 'g1')).toBe(0);
    expect(await count("SELECT sessionId FROM sessions WHERE role = 'garage' AND entityId = ?", 'g1')).toBe(0);
    expect(await count('SELECT id FROM pin_reservations WHERE entityId = ?', 'g1')).toBe(0);
    expect(await count('SELECT id FROM credit_referral_awards WHERE id = ?', 'g1')).toBe(0);
    expect(await count("SELECT id FROM private_pins WHERE id = 'pin-g1'")).toBe(0);
    expect(await count("SELECT id FROM private_pins WHERE id = 'pin-other'")).toBe(1);
    expect(await count("SELECT id FROM retired_pins WHERE id = 'hash-g1'")).toBe(1);
    const d1Job = ((await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind('g1').all()).results || [])[0] as Record<string, unknown>;
    expect(d1Job.status).toBe('completed');
    expect(d1Job.phase).toBe('complete');
    expect(JSON.parse(String(d1Job.extraJson))).toMatchObject({ completedBy: 'admin-uid' });
    const d1Logs = ((await db.prepare('SELECT actionType FROM activity_logs WHERE garageId = ?').bind('g1').all()).results || []) as Array<{ actionType: string }>;
    expect(d1Logs).toHaveLength(1);
    expect(d1Logs[0].actionType).toBe('garage_delete');
  });

  it('blocks a credit grant with the A4 fence while a deletion is in progress, identically', async () => {
    seedFirestore();
    const fsClaim = await adminPost('/api/garages/delete', { garageId: 'g1' });
    expect(fsClaim.status).toBe(202);
    const fsFence = await adminPost('/api/garages/g1/credit-grants', {
      amount: 600, paymentAmountEgp: 600, paymentConfirmed: true, reason: 'fence check', idempotencyKey: 'fence-key-1'
    });
    expect(fsFence.status).toBe(409);
    expect(fsFence.body).toEqual({ success: false, error: expect.any(String) });

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Claim = await adminPost('/api/garages/delete', { garageId: 'g1' });
    expect(d1Claim.status).toBe(202);
    const d1Fence = await adminPost('/api/garages/g1/credit-grants', {
      amount: 600, paymentAmountEgp: 600, paymentConfirmed: true, reason: 'fence check', idempotencyKey: 'fence-key-1'
    });
    expect(d1Fence.status).toBe(409);
    expect(d1Fence.body).toEqual(fsFence.body);
  });

  it('enforces admin-only authority and identical not-found handling', async () => {
    seedFirestore();
    const fsForbidden = await garagePost('/api/garages/delete', { garageId: 'g1' });
    expect(fsForbidden.status).toBe(403);
    expect(stripVolatile(fsForbidden.body)).toEqual({ success: false, code: 'FORBIDDEN', error: 'FORBIDDEN: Admin role required', statusCode: 403 });
    const fsMissing = await adminPost('/api/garages/delete', { garageId: 'missing-garage' });
    expect(fsMissing.status).toBe(404);
    expect(fsMissing.body).toEqual({ success: false, code: 'GARAGE_NOT_FOUND', error: 'GARAGE_NOT_FOUND', statusCode: 404 });
    const fsNoJob = await adminGet('/api/garages/delete-status?garageId=g1');
    expect(fsNoJob.status).toBe(404);
    expect(fsNoJob.body).toEqual({ success: false, code: 'DELETION_JOB_NOT_FOUND', error: 'DELETION_JOB_NOT_FOUND', statusCode: 404 });
    const fsForbiddenStep = await garagePost('/api/garages/delete-step', {
      garageId: 'g1', jobToken: '00000000-0000-4000-8000-000000000000'
    });
    expect(fsForbiddenStep.status).toBe(403);

    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const d1Forbidden = await garagePost('/api/garages/delete', { garageId: 'g1' });
    expect(d1Forbidden.status).toBe(403);
    expect(stripVolatile(d1Forbidden.body)).toEqual(stripVolatile(fsForbidden.body));
    const d1Missing = await adminPost('/api/garages/delete', { garageId: 'missing-garage' });
    expect(d1Missing.status).toBe(404);
    expect(d1Missing.body).toEqual(fsMissing.body);
    const d1NoJob = await adminGet('/api/garages/delete-status?garageId=g1');
    expect(d1NoJob.status).toBe(404);
    expect(d1NoJob.body).toEqual(fsNoJob.body);
    const d1ForbiddenStep = await garagePost('/api/garages/delete-step', {
      garageId: 'g1', jobToken: '00000000-0000-4000-8000-000000000000'
    });
    expect(d1ForbiddenStep.status).toBe(403);
    expect(stripVolatile(d1ForbiddenStep.body)).toEqual(stripVolatile(fsForbiddenStep.body));
  });
});
