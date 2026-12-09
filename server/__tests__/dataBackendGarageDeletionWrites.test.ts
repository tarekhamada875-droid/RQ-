/**
 * Phase 3 PR 8 — the garage deletion engine (claim with resumable lease,
 * bounded client sweep steps, finalize with the audit log and PIN
 * retirement, and the A4 money fence). Firebase erasure PR 2 batch 8: D1 is
 * the only backend, so the parity legs are collapsed onto the D1 assertions
 * with pinned values.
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

describe('Phase 3 PR 8 — garage deletion flow (D1)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('completes the full deletion flow and sweeps exactly the owned data', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const run = await runDeletionToCompletion();
    expect(run.steps.at(-1)).toMatchObject({ success: true, status: 'completed', phase: 'complete' });
    const status = await adminGet('/api/garages/delete-status?garageId=g1');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ success: true, garageId: 'g1', status: 'completed', phase: 'complete' });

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
    const job = ((await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind('g1').all()).results || [])[0] as Record<string, unknown>;
    expect(job.status).toBe('completed');
    expect(job.phase).toBe('complete');
    expect(JSON.parse(String(job.extraJson))).toMatchObject({ completedBy: 'admin-uid' });
    const logs = ((await db.prepare('SELECT actionType FROM activity_logs WHERE garageId = ?').bind('g1').all()).results || []) as Array<{ actionType: string }>;
    expect(logs).toHaveLength(1);
    expect(logs[0].actionType).toBe('garage_delete');
  });

  it('blocks a credit grant with the A4 fence while a deletion is in progress', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const claim = await adminPost('/api/garages/delete', { garageId: 'g1' });
    expect(claim.status).toBe(202);
    const fence = await adminPost('/api/garages/g1/credit-grants', {
      amount: 600, paymentAmountEgp: 600, paymentConfirmed: true, reason: 'fence check', idempotencyKey: 'fence-key-1'
    });
    expect(fence.status).toBe(409);
    expect(fence.body).toMatchObject({ success: false, error: expect.any(String) });
  });

  it('enforces admin-only authority and identical not-found handling', async () => {
    const db = createTestD1();
    await seedD1(db);
    d1State.db = db;
    const forbidden = await garagePost('/api/garages/delete', { garageId: 'g1' });
    expect(forbidden.status).toBe(403);
    expect(stripVolatile(forbidden.body)).toEqual({ success: false, code: 'FORBIDDEN', error: 'FORBIDDEN: Admin role required', statusCode: 403 });
    const missing = await adminPost('/api/garages/delete', { garageId: 'missing-garage' });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ success: false, code: 'GARAGE_NOT_FOUND', error: 'GARAGE_NOT_FOUND', statusCode: 404 });
    const noJob = await adminGet('/api/garages/delete-status?garageId=g1');
    expect(noJob.status).toBe(404);
    expect(noJob.body).toEqual({ success: false, code: 'DELETION_JOB_NOT_FOUND', error: 'DELETION_JOB_NOT_FOUND', statusCode: 404 });
    const forbiddenStep = await garagePost('/api/garages/delete-step', {
      garageId: 'g1', jobToken: '00000000-0000-4000-8000-000000000000'
    });
    expect(forbiddenStep.status).toBe(403);
    expect(stripVolatile(forbiddenStep.body)).toEqual({ success: false, code: 'FORBIDDEN', error: 'FORBIDDEN: Admin role required', statusCode: 403 });
  });
});
