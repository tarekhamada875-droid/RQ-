import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage, updateGarageFields } from '../../server/db/repos/garages';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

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
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api, d1State);

type VehicleTestBackend = 'firestore' | 'd1';
// Firebase erasure PR 2 batch 3: the Firestore fallback was deleted from the
// vehicle routes, so the scenarios run on D1 — the only backend.
const VEHICLE_BACKENDS: VehicleTestBackend[] = ['d1'];
const testGarageId = 'worker-test-garage-cf5';

const DEFAULT_GARAGE_SEED = {
  name: 'Worker Test Garage',
  hourlyRate: 10,
  overnightRate: 50,
  dailyCapacity: 100,
  carsInside: 0,
  todayCount: 0,
  todayRevenue: 0,
  totalRevenue: 0,
  totalVehiclesOut: 0,
  isTrial: false,
  balanceExpiry: '2099-12-31'
};

async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>, fields: Record<string, unknown>) {
  await db.prepare('DELETE FROM garages WHERE id = ?').bind(testGarageId).run();
  await insertGarage(db, {
    id: testGarageId,
    name: (fields.name as string) ?? null,
    hourlyRate: (fields.hourlyRate as number) ?? null,
    overnightRate: (fields.overnightRate as number) ?? null,
    dailyCapacity: (fields.dailyCapacity as number) ?? null,
    isTrial: (fields.isTrial as boolean) ?? false,
    billingModel: (fields.billingModel as string) ?? null,
    credits: (fields.credits as number) ?? null,
    balanceExpiry: typeof fields.balanceExpiry === 'string' ? Date.parse(fields.balanceExpiry) : (fields.balanceExpiry as number) ?? null
  });
  const counters: Record<string, unknown> = {};
  for (const column of ['carsInside', 'todayCount', 'todayRevenue', 'totalRevenue', 'totalVehiclesOut', 'lastTransactionDate']) {
    if (fields[column] !== undefined) counters[column] = fields[column];
  }
  if (Object.keys(counters).length > 0) {
    await updateGarageFields(db, testGarageId, counters);
  }
}

/** Seeds the garage doc into the active store (Firestore always, D1 when the D1 backend is armed). */
async function seedGarage(fields: Record<string, unknown>) {
  mockDb.seed(`garages/${testGarageId}`, fields);
  if (d1State.db) await seedD1Garage(d1State.db, fields);
}

async function seedSubscriber(fields: { plateRaw: string; startDate: string; endDate: string }) {
  const subscriberId = `plate_${Buffer.from(fields.plateRaw).toString('base64url')}`;
  mockDb.seed(`garages/${testGarageId}/subscribers/${subscriberId}`, {
    plateNumberRaw: fields.plateRaw,
    startDate: fields.startDate,
    endDate: fields.endDate
  });
  if (d1State.db) {
    await d1State.db.prepare(
      'INSERT OR IGNORE INTO subscribers (garageId, id, plateNumberRaw, startDate, endDate, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(testGarageId, subscriberId, fields.plateRaw, fields.startDate, fields.endDate, Date.now()).run();
  }
  return subscriberId;
}

/** Backend-aware garage column read for parity assertions. */
async function garageField(column: string): Promise<unknown> {
  if (d1State.db) {
    const row = await d1State.db.prepare(`SELECT ${column} FROM garages WHERE id = ?`).bind(testGarageId).first();
    return row ? row[column] : undefined;
  }
  return mockDb.records.get(`garages/${testGarageId}`)?.[column];
}

async function vehicleExists(plateRaw: string): Promise<boolean> {
  if (d1State.db) {
    const row = await d1State.db.prepare('SELECT id FROM vehicles WHERE garageId = ? AND id = ?').bind(testGarageId, plateRaw).first();
    return Boolean(row);
  }
  return mockDb.records.has(`garages/${testGarageId}/vehicles/${plateRaw}`);
}

async function vehicleField(plateRaw: string, column: string): Promise<unknown> {
  if (d1State.db) {
    const row = await d1State.db.prepare('SELECT * FROM vehicles WHERE garageId = ? AND id = ?').bind(testGarageId, plateRaw).first();
    return row ? row[column] : undefined;
  }
  return mockDb.records.get(`garages/${testGarageId}/vehicles/${plateRaw}`)?.[column];
}

/** Seeds a vehicle doc into the active store (Firestore always, D1 when armed). */
async function seedVehicle(fields: Record<string, unknown>) {
  const plateRaw = String(fields.plateNumberRaw);
  mockDb.seed(`garages/${testGarageId}/vehicles/${plateRaw}`, fields);
  if (d1State.db) {
    const entryTime = typeof fields.entryTime === 'string' ? Date.parse(fields.entryTime) : (fields.entryTime as number) ?? null;
    await d1State.db.prepare(
      `INSERT INTO vehicles (garageId, id, plateNumber, plateNumberRaw, status, type, entryTime, enteredByUid, enteredByEntityId, enteredByRole)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      testGarageId,
      plateRaw,
      fields.plateNumber ?? null,
      fields.plateNumberRaw ?? null,
      fields.status ?? null,
      fields.type ?? null,
      Number.isFinite(entryTime) ? entryTime : null,
      fields.enteredByUid ?? null,
      fields.enteredByEntityId ?? null,
      fields.enteredByRole ?? null
    ).run();
  }
}

async function countSubscribers(): Promise<number> {
  if (d1State.db) {
    const row = await d1State.db.prepare('SELECT COUNT(*) AS n FROM subscribers WHERE garageId = ?').bind(testGarageId).first();
    return Number(row?.n ?? 0);
  }
  return [...mockDb.records.keys()].filter((path) => path.includes('/subscribers/')).length;
}

async function countActivityLogs(): Promise<number> {
  if (d1State.db) {
    const row = await d1State.db.prepare('SELECT COUNT(*) AS n FROM activity_logs').first();
    return Number(row?.n ?? 0);
  }
  return [...mockDb.records.keys()].filter((path) => path.startsWith('activity_logs/')).length;
}

/** Finds the most recent activity log of a type, with its payload flattened. */
async function findActivityLog(actionType: string): Promise<any> {
  if (d1State.db) {
    const row = await d1State.db.prepare(
      'SELECT * FROM activity_logs WHERE actionType = ? ORDER BY timestamp DESC LIMIT 1'
    ).bind(actionType).first() as any;
    if (!row) return null;
    const payload = row.payloadJson ? JSON.parse(row.payloadJson) : {};
    const { payloadJson, ...rest } = row;
    return { ...rest, ...payload };
  }
  return [...mockDb.records.values()].find((r: any) => r.actionType === actionType) || null;
}

async function hasLedgerRegularEntryDebit(): Promise<boolean> {
  if (d1State.db) {
    const row = await d1State.db.prepare(
      "SELECT COUNT(*) AS n FROM credit_ledger WHERE garageId = ? AND kind = 'regular_entry_debit' AND amount = 1"
    ).bind(testGarageId).first();
    return Number(row?.n ?? 0) > 0;
  }
  return [...mockDb.records.values()].some((record: any) => record.kind === 'regular_entry_debit' && record.amount === 1);
}

/** Arms the request env for one parametrized run (outer beforeEach disarms). */
async function useBackend(backend: VehicleTestBackend) {
  if (backend === 'd1') {
    d1State.db = createTestD1();
    await seedD1Garage(d1State.db, DEFAULT_GARAGE_SEED);
  } else {
    d1State.db = null;
  }
}

describe('CF5 — Cloudflare Worker Vehicle Operational Routes', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };

  beforeEach(async () => {
    d1State.db = null;
    mockDb.clear();
    mockDb.seed(`garages/${testGarageId}`, { ...DEFAULT_GARAGE_SEED });
  });

  for (const backend of VEHICLE_BACKENDS) {
  it(`1. POST /api/vehicles/check-in validates inputs and checks in a vehicle [${backend}]`, async () => {
    await useBackend(backend);
    // Unauthenticated
    const unauthRes = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'أ ب ج 1234' })
    }));
    expect(unauthRes.status).toBe(401);

    // Missing plate (using admin token because operator is restricted)
    const missingPlateRes = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({ garageId: testGarageId })
    }), workerEnv);
    expect(missingPlateRes.status).toBe(400);

    const invalidTypeRes = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        garageId: testGarageId,
        plateNumber: 'ABC 9999',
        plateRaw: 'ABC9999',
        type: 'motorcycle'
      })
    }), workerEnv);
    expect(invalidTypeRes.status).toBe(400);
    expect(await invalidTypeRes.json()).toMatchObject({ success: false, error: 'INVALID_VEHICLE_TYPE' });
    expect(await vehicleExists('ABC9999')).toBe(false);

    // Valid check-in
    const validCheckInRes = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token',
        'x-idempotency-key': 'idemp_checkin_1'
      },
      body: JSON.stringify({
        garageId: testGarageId,
        plateNumber: 'أ ب ج 1234',
        plateRaw: 'أبج1234',
        type: 'hourly'
      })
    }), workerEnv);

    expect(validCheckInRes.status).toBe(200);
    const body = await validCheckInRes.json() as any;
    expect(body.success).toBe(true);
    expect(body.data).toBeDefined();
    expect(body.data.vehicle.status).toBe('inside');
    expect(body.data.carsInside).toBe(1);

    // Replay idempotency
    const replayRes = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token',
        'x-idempotency-key': 'idemp_checkin_1'
      },
      body: JSON.stringify({
        garageId: testGarageId,
        plateNumber: 'أ ب ج 1234',
        plateRaw: 'أبج1234',
        type: 'hourly'
      })
    }), workerEnv);
    expect(replayRes.status).toBe(200);
  });

  it(`debits one prepaid credit atomically and returns the auditable remaining balance [${backend}]`, async () => {
    await useBackend(backend);
    await seedGarage({ billingModel: 'prepaid_credits', credits: 3 });
    const response = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token', 'x-idempotency-key': 'prepaid-entry-1' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'ABC 1111', plateRaw: 'ABC1111' }),
    }), workerEnv);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: { credits: 2, remainingCredits: 2, creditDebit: { amount: 1 } } });
    expect(await garageField('credits')).toBe(2);
    expect(await hasLedgerRegularEntryDebit()).toBe(true);
  });

  it(`blocks a prepaid regular entry at zero credits without writing vehicle state [${backend}]`, async () => {
    await useBackend(backend);
    await seedGarage({ billingModel: 'prepaid_credits', credits: 0 });
    const response = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'ABC 2222', plateRaw: 'ABC2222' }),
    }), workerEnv);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ success: false, error: 'رصيد غير كافٍ لإتمام هذه العملية' });
    expect(await vehicleExists('ABC2222')).toBe(false);
  });

  it(`does not debit prepaid credits for a monthly subscriber check-in attempt [${backend}]`, async () => {
    await useBackend(backend);
    await seedGarage({ billingModel: 'prepaid_credits', credits: 7 });
    await seedSubscriber({ plateRaw: 'ABC1234', startDate: '2020-01-01', endDate: '2099-12-31' });
    const response = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'ABC 1234', plateRaw: 'ABC1234' }),
    }), workerEnv);
    expect(response.status).toBe(409);
    expect(await garageField('credits')).toBe(7);
  });

  it(`returns the already-inside vehicle in the ALREADY_INSIDE 409 body so the client echo can learn (zero extra reads) [${backend}]`, async () => {
    await useBackend(backend);
    // 409-learn (owner DevTools find 2026-12-01): the vehicle doc was already
    // read for the duplicate decision — the conflict body carries it so the
    // client's instant-lookup echo learns the car is inside and the red
    // checkout button appears instead of a dead-end toast.
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' };
    const checkInBody = JSON.stringify({ garageId: testGarageId, plateNumber: 'ZZZ 7777', plateRaw: 'ZZZ7777', type: 'hourly' });
    const first = await api.fetch(new Request('http://localhost/api/vehicles/check-in', { method: 'POST', headers, body: checkInBody }), workerEnv);
    expect(first.status).toBe(200);

    const conflict = await api.fetch(new Request('http://localhost/api/vehicles/check-in', { method: 'POST', headers, body: checkInBody }), workerEnv);
    expect(conflict.status).toBe(409);
    const body = await conflict.json();
    expect(body).toMatchObject({ success: false, error: 'هذه السيارة موجودة بالفعل بالداخل' });
    expect(body.vehicle).toMatchObject({
      id: 'ZZZ7777',
      plateNumberRaw: 'ZZZ7777',
      type: 'hourly',
      status: 'inside',
      isSubscriber: false,
    });
    expect(typeof body.vehicle.entryTime).toBe('string');
    // PII: no actor identities travel on the error path.
    expect(body.vehicle.staffId).toBeUndefined();
    expect(body.vehicle.enteredByUid).toBeUndefined();
    expect(body.vehicle.enteredByRole).toBeUndefined();
  });

  it(`does not attach a vehicle payload to non-conflict 409s [${backend}]`, async () => {
    await useBackend(backend);
    await seedGarage({ billingModel: 'prepaid_credits', credits: 0 });
    const response = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'YYY 2222', plateRaw: 'YYY2222' }),
    }), workerEnv);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe('رصيد غير كافٍ لإتمام هذه العملية');
    expect(body.vehicle).toBeUndefined();
  });
  }

  for (const backend of VEHICLE_BACKENDS) {
  it(`permanently consumes the credit on vehicle deletion \u2014 never restored [${backend}]`, async () => {
    await useBackend(backend);
    await seedGarage({ billingModel: 'prepaid_credits', credits: 1 });
    const checkIn = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token', 'x-idempotency-key': 'prepaid-entry-restore-1' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'ABC 3333', plateRaw: 'ABC3333' }),
    }), workerEnv);
    expect(checkIn.status).toBe(200);
    const deletion = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token', 'x-idempotency-key': 'prepaid-delete-restore-1' },
      body: JSON.stringify({ garageId: testGarageId, vehicleId: 'ABC3333', refundAmount: 0 }),
    }), workerEnv);
    expect(deletion.status).toBe(200);
    // Owner rule (2026-12-04): the credit consumed at check-in is never
    // returned — deletion is a records correction, not a refund.
    expect(await garageField('credits')).toBe(0);
  });

  it(`allows the same garage entity to correct its entry after re-login with a new Firebase UID [${backend}]`, async () => {
    await useBackend(backend);
    const entry = {
      role: 'garage',
      initialToken: `Bearer valid-garage-token-${testGarageId}`,
      reloginToken: `Bearer valid-garage-relogin-token-${testGarageId}`,
      plateNumber: 'GRG 4444',
      plateRaw: 'GRG4444',
      entrantEntityId: testGarageId,
      originalUid: `garage-uid-${testGarageId}`
    };

    const checkIn = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: entry.initialToken },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: entry.plateNumber, plateRaw: entry.plateRaw })
    }), workerEnv);
    expect(checkIn.status).toBe(200);

    expect(await vehicleField(entry.plateRaw, 'enteredByUid')).toBe(entry.originalUid);
    expect(await vehicleField(entry.plateRaw, 'enteredByEntityId')).toBe(entry.entrantEntityId);
    expect(await vehicleField(entry.plateRaw, 'enteredByRole')).toBe(entry.role);

    const correction = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: entry.reloginToken, 'x-idempotency-key': `relogin-correction-${entry.role}` },
      body: JSON.stringify({ garageId: testGarageId, vehicleId: entry.plateRaw, refundAmount: 0 })
    }), workerEnv);
    expect(correction.status).toBe(200);
  });

  it(`denies peer, unidentified-legacy, and admin corrections — only the entrant account may delete [${backend}]`, async () => {
    await useBackend(backend);
    await seedVehicle({
      plateNumber: 'LEGACY 123',
      plateNumberRaw: 'LEGACY123',
      status: 'outside',
      enteredByUid: `garage-uid-${testGarageId}`,
      enteredByEntityId: testGarageId
    });
    const legacyDenied = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer valid-garage-token-${testGarageId}`, 'x-idempotency-key': 'legacy-garage-correction' },
      body: JSON.stringify({ garageId: testGarageId, vehicleId: 'LEGACY123', refundAmount: 0 })
    }), workerEnv);
    expect(legacyDenied.status).toBe(403);
    expect(await vehicleField('LEGACY123', 'status')).toBe('outside');

    await seedVehicle({
      plateNumber: 'PEER 1234',
      plateNumberRaw: 'PEER1234',
      status: 'outside',
      enteredByUid: `garage-uid-${testGarageId}`,
      enteredByEntityId: testGarageId,
      enteredByRole: 'garage'
    });
    const peerDenied = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-garage-token-other-garage', 'x-idempotency-key': 'peer-garage-correction' },
      body: JSON.stringify({ garageId: testGarageId, vehicleId: 'PEER1234', refundAmount: 0 })
    }), workerEnv);
    expect(peerDenied.status).toBe(403);
    expect(await vehicleField('PEER1234', 'status')).toBe('outside');

    // Owner rule (2026-12-04): no role bypasses the entrant rule — admin
    // correction access is gone.
    const adminCorrection = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token', 'x-idempotency-key': 'admin-legacy-correction' },
      body: JSON.stringify({ garageId: testGarageId, vehicleId: 'LEGACY123', refundAmount: 0 })
    }), workerEnv);
    expect(adminCorrection.status).toBe(403);
  });

  it(`allows the entrant to delete at any age \u2014 the 5-minute window is gone (owner rule 2026-12-05) [${backend}]`, async () => {
    await useBackend(backend);
    const garageToken = `Bearer valid-garage-token-${testGarageId}`;
    const now = Date.now();
    // No daily cap: 5 deletes in a row all succeed (old limit was 3).
    for (let index = 1; index <= 5; index += 1) {
      await seedVehicle({
        plateNumber: `fresh-error-${index}`,
        plateNumberRaw: `fresh-error-${index}`,
        status: 'outside',
        entryTime: new Date(now - 30_000).toISOString(),
        enteredByUid: `garage-uid-${testGarageId}`,
        enteredByEntityId: testGarageId,
        enteredByRole: 'garage',
      });
      const response = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: garageToken, 'x-idempotency-key': `fresh-correction-${index}` },
        body: JSON.stringify({ garageId: testGarageId, vehicleId: `fresh-error-${index}`, refundAmount: 0 }),
      }), workerEnv);
      expect(response.status).toBe(200);
    }
    if (backend === 'firestore') {
      expect(mockDb.records.get(`garages/${testGarageId}`)?.dailyDeletionCount).toBeUndefined();
    }

    // Hours-old and days-old entries delete just the same \u2014 the visit
    // and its receipt are erased as if the car never existed.
    for (const [plate, ageMs] of [['OLD6H', 6 * 60_000], ['OLD1D', 26 * 60 * 60_000]] as const) {
      await seedVehicle({
        plateNumber: plate,
        plateNumberRaw: plate,
        status: 'outside',
        entryTime: new Date(now - ageMs).toISOString(),
        enteredByUid: `garage-uid-${testGarageId}`,
        enteredByEntityId: testGarageId,
        enteredByRole: 'garage',
      });
      const response = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: garageToken, 'x-idempotency-key': `old-correction-${plate}` },
        body: JSON.stringify({ garageId: testGarageId, vehicleId: plate, refundAmount: 0 }),
      }), workerEnv);
      expect(response.status).toBe(200);
      expect(await vehicleExists(plate)).toBe(false);
    }

    // A record with no parseable entryTime is deletable too \u2014 the
    // window (and its fail-closed expired rule) no longer exists.
    await seedVehicle({
      plateNumber: 'NOTIME 123',
      plateNumberRaw: 'NOTIME123',
      status: 'outside',
      enteredByUid: `garage-uid-${testGarageId}`,
      enteredByEntityId: testGarageId,
      enteredByRole: 'garage',
    });
    const noTimeDelete = await api.fetch(new Request('http://localhost/api/vehicles/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: garageToken, 'x-idempotency-key': 'notime-correction' },
      body: JSON.stringify({ garageId: testGarageId, vehicleId: 'NOTIME123', refundAmount: 0 }),
    }), workerEnv);
    expect(noTimeDelete.status).toBe(200);
    expect(await vehicleExists('NOTIME123')).toBe(false);
  });
  }

  for (const backend of VEHICLE_BACKENDS) {
  it(`resolves deterministic subscribers and keeps monthly subscribers out of the paid flow [${backend}]`, async () => {
    await useBackend(backend);
    const deterministicPlateRaw = 'ABC1234';
    await seedSubscriber({ plateRaw: deterministicPlateRaw, startDate: '2020-01-01', endDate: '2099-12-31' });

    const deterministicResponse = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'ABC 1234', plateRaw: deterministicPlateRaw })
    }), workerEnv);

    expect(deterministicResponse.status).toBe(409);
    expect(await deterministicResponse.json()).toMatchObject({ success: false });
    const deterministicReadCount = mockDb.documentReadCount;

    const legacyPlateRaw = 'XYZ9876';
    if (backend === 'firestore') {
      // Firestore read-budget regression: the legacy plate costs exactly the
      // deterministic probe plus the two bounded fallback reads.
      mockDb.seed(`garages/${testGarageId}/subscribers/legacy-sub`, {
        plateNumber: 'XYZ 9876',
        plateNumberRaw: legacyPlateRaw,
        startDate: '2020-01-01',
        endDate: '2099-12-31'
      });
      mockDb.resetDocumentCounts();
      const legacyResponse = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
        body: JSON.stringify({ garageId: testGarageId, plateNumber: 'XYZ 9876', plateRaw: legacyPlateRaw })
      }), workerEnv);

      expect(legacyResponse.status).toBe(409);
      expect(await legacyResponse.json()).toMatchObject({ success: false });
      expect(mockDb.documentReadCount).toBe(deterministicReadCount + 2);
    } else {
      await seedSubscriber({ plateRaw: legacyPlateRaw, startDate: '2020-01-01', endDate: '2099-12-31' });
      const legacyResponse = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
        body: JSON.stringify({ garageId: testGarageId, plateNumber: 'XYZ 9876', plateRaw: legacyPlateRaw })
      }), workerEnv);

      expect(legacyResponse.status).toBe(409);
      expect(await legacyResponse.json()).toMatchObject({ success: false });
      expect(await garageField('credits')).toBeNull();
    }
  });
  }

  for (const backend of VEHICLE_BACKENDS) {
  it(`2. POST /api/vehicles/check-out processes vehicle exit and calculates cost [${backend}]`, async () => {
    await useBackend(backend);
    // Check in vehicle first
    await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        garageId: testGarageId,
        plateNumber: 'س ص ع 5678',
        plateRaw: 'سصع5678',
        type: 'hourly'
      })
    }), workerEnv);

    // Check out
    const checkOutRes = await api.fetch(new Request('http://localhost/api/vehicles/check-out', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token',
        'x-idempotency-key': 'idemp_checkout_1'
      },
      body: JSON.stringify({
        garageId: testGarageId,
        vehicleId: 'سصع5678',
        idempotencyKey: 'idemp_checkout_1'
      })
    }), workerEnv);

    expect(checkOutRes.status).toBe(200);
    const body = await checkOutRes.json() as any;
    expect(body.success).toBe(true);
    expect(typeof body.data.cost).toBe('number');
    expect(body.data.carsInside).toBe(0);
    expect(typeof body.data.totalVehiclesOut).toBe('number');
    expect(typeof body.data.todayRevenue).toBe('number');
    expect(typeof body.data.totalRevenue).toBe('number');
    expect(typeof body.data.todayCount).toBe('number');
    expect(typeof body.data.lastTransactionDate).toBe('string');

    const replayRes = await api.fetch(new Request('http://localhost/api/vehicles/check-out', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token',
        'x-idempotency-key': 'idemp_checkout_1'
      },
      body: JSON.stringify({ garageId: testGarageId, vehicleId: 'سصع5678', idempotencyKey: 'idemp_checkout_1' })
    }), workerEnv);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual({ success: true, data: body.data });

    // PR E (wiring audit): check-out no longer writes an activity_logs doc —
    // the check-in dedup mirrors it. The check-out + its idempotent replay
    // must write zero activity logs.
    expect(await countActivityLogs()).toBe(0);

    // Owner decision 2026-11-30 (D5 vehicles): the finished visit is deleted
    // once it finishes — no status:'outside' shell remains, and the
    // idempotent replay above must not resurrect it.
    expect(await vehicleExists('سصع5678')).toBe(false);
    expect(await vehicleExists('س ص ع 5678')).toBe(false);
  });
  }

  for (const backend of VEHICLE_BACKENDS) {
  it(`2b. a finished visit frees its plate — the next check-in is a fresh visit [${backend}]`, async () => {
    await useBackend(backend);
    const post = (path: string, body: Record<string, unknown>) => api.fetch(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid-admin-token' },
      body: JSON.stringify(body)
    }), workerEnv);

    const firstIn = await post('/api/vehicles/check-in', { garageId: testGarageId, plateNumber: 'ب ج د 1111', plateRaw: 'بجد1111', type: 'hourly' });
    expect(firstIn.status).toBe(200);

    const out = await post('/api/vehicles/check-out', { garageId: testGarageId, vehicleId: 'بجد1111' });
    expect(out.status).toBe(200);
    expect(await vehicleExists('بجد1111')).toBe(false);

    // Re-entry: the deleted doc must not block the next visit — the car
    // checks in again as a fresh visit, and the inside counter returns to 1.
    const secondIn = await post('/api/vehicles/check-in', { garageId: testGarageId, plateNumber: 'ب ج د 1111', plateRaw: 'بجد1111', type: 'hourly' });
    expect(secondIn.status).toBe(200);
    expect(await vehicleField('بجد1111', 'status')).toBe('inside');
    expect(await garageField('carsInside')).toBe(1);

    // Subscribers are untouched by the visit deletion (owner decision):
    // the subscriber collection is never written by check-out — assert the
    // flow above created/removed nothing there.
    expect(await countSubscribers()).toBe(0);
  });
  }

  it('rejects cross-garage vehicle mutations before writing state', async () => {
    // Auth is D1-only since batch 11 — arm D1 instead of relying on the
    // 5-minute auth session cache being warm from earlier tests.
    d1State.db = createTestD1();
    const before = [...mockDb.records.entries()];
    const response = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-garage-token-other-garage'
      },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'أ ب ج 9999', plateRaw: 'أبج9999' })
    }), workerEnv);

    expect(response.status).toBe(403);
    expect([...mockDb.records.entries()]).toEqual(before);
  });

  it('4. GET /api/vehicles/inside and GET /api/vehicles/history return live operational state', async () => {
    await useBackend('d1');
    // Check in vehicle
    await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({
        garageId: testGarageId,
        plateNumber: 'ل م ن 4321',
        plateRaw: 'لمن4321',
        type: 'hourly'
      })
    }), workerEnv);

    // Query inside vehicles
    const insideRes = await api.fetch(new Request(`http://localhost/api/vehicles/inside?garageId=${testGarageId}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(insideRes.status).toBe(200);
    const insideBody = await insideRes.json() as any;
    expect(insideBody.success).toBe(true);
    expect(Array.isArray(insideBody.vehicles)).toBe(true);
    expect(insideBody.vehicles.some((v: any) => v.id === 'لمن4321')).toBe(true);

    // Query activity history
    const historyRes = await api.fetch(new Request(`http://localhost/api/vehicles/history?garageId=${testGarageId}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);

    expect(historyRes.status).toBe(200);
    const historyBody = await historyRes.json() as any;
    expect(historyBody.success).toBe(true);
    expect(Array.isArray(historyBody.logs)).toBe(true);
  });

  it('filters vehicle history by Cairo date before applying the result limit', async () => {
    await useBackend('d1');
    const db = d1State.db as NonNullable<D1BackendTestState['db']>;
    const seedLog = async (id: string, actionType: string, timestamp: number) => {
      await db.prepare(
        'INSERT INTO activity_logs (id, garageId, actionType, timestamp, createdAt) VALUES (?, ?, ?, ?, ?)'
      ).bind(id, testGarageId, actionType, timestamp, timestamp).run();
    };
    for (let index = 0; index < 55; index += 1) {
      await seedLog(`previous-day-${index}`, 'check_out', Date.parse(`2026-10-23T12:${String(index % 60).padStart(2, '0')}:00.000Z`));
    }
    await seedLog('current-day-oldest', 'check_in', Date.parse('2026-10-24T06:00:00.000Z'));
    await seedLog('current-day-newest', 'check_out', Date.parse('2026-10-24T18:00:00.000Z'));

    const response = await api.fetch(new Request(
      `http://localhost/api/vehicles/history?garageId=${testGarageId}&date=2026-10-24&limit=2`,
      { headers: { Authorization: 'Bearer valid-admin-token' } }
    ), workerEnv);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      count: 2,
      logs: [
        { id: 'current-day-newest' },
        { id: 'current-day-oldest' }
      ]
    });

    const invalidDateResponse = await api.fetch(new Request(
      `http://localhost/api/vehicles/history?garageId=${testGarageId}&date=2026-02-31`,
      { headers: { Authorization: 'Bearer valid-admin-token' } }
    ), workerEnv);
    expect(invalidDateResponse.status).toBe(400);
    expect(await invalidDateResponse.json()).toMatchObject({ success: false, error: 'INVALID_DATE' });
  });

  for (const backend of VEHICLE_BACKENDS) {
  it(`resets todayRevenue and todayCount on the first check-in of a new day [${backend}]`, async () => {
    await useBackend(backend);
    // Seed a garage whose last transaction was yesterday, with yesterday's
    // accumulators still on the garage document. The first check-in of today
    // must zero todayRevenue and reset todayCount to 1 (this entry).
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-02T10:00:00Z')); // 12:00 Cairo
    try {
      await seedGarage({
        name: 'Worker Test Garage',
        hourlyRate: 10,
        overnightRate: 50,
        dailyCapacity: 100,
        carsInside: 0,
        todayCount: 17,
        todayRevenue: 2900,
        totalRevenue: 2900,
        totalVehiclesOut: 0,
        isTrial: false,
        balanceExpiry: '2099-12-31',
        lastTransactionDate: '2026-11-01',
      });

      const response = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer valid-admin-token',
          'x-idempotency-key': 'idemp_new_day_checkin_1'
        },
        body: JSON.stringify({
          garageId: testGarageId,
          plateNumber: 'س ص ع 0001',
          plateRaw: 'سصع0001',
          type: 'hourly'
        })
      }), workerEnv);

      expect(response.status).toBe(200);
      const body = await response.json() as any;
      expect(body.success).toBe(true);
      // First check-in of a new day must clear yesterday's accumulators.
      expect(body.data.dailyCount).toBe(1);
      // The garage document must also be reset.
      expect(await garageField('todayRevenue')).toBe(0);
      expect(await garageField('todayCount')).toBe(1);
      expect(await garageField('lastTransactionDate')).toBe('2026-11-02');
    } finally {
      vi.useRealTimers();
    }
  });

  it(`preserves todayRevenue and increments todayCount when checking in on the same day [${backend}]`, async () => {
    await useBackend(backend);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-02T10:00:00Z'));
    try {
      await seedGarage({
        name: 'Worker Test Garage',
        hourlyRate: 10,
        overnightRate: 50,
        dailyCapacity: 100,
        carsInside: 2,
        todayCount: 5,
        todayRevenue: 350,
        totalRevenue: 350,
        totalVehiclesOut: 0,
        isTrial: false,
        balanceExpiry: '2099-12-31',
        lastTransactionDate: '2026-11-02',
      });

      const response = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer valid-admin-token',
          'x-idempotency-key': 'idemp_same_day_checkin_1'
        },
        body: JSON.stringify({
          garageId: testGarageId,
          plateNumber: 'س ص ع 0002',
          plateRaw: 'سصع0002',
          type: 'hourly'
        })
      }), workerEnv);

      expect(response.status).toBe(200);
      const body = await response.json() as any;
      expect(body.success).toBe(true);
      expect(body.data.dailyCount).toBe(6);
      expect(await garageField('todayRevenue')).toBe(350);
      expect(await garageField('todayCount')).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
  }


  it('GET /api/vehicles/by-plate serves the BFF single-read plate lookup', async () => {
    await useBackend('d1');
    // Unauthenticated requests are refused before any read.
    const unauthRes = await api.fetch(new Request(`http://localhost/api/vehicles/by-plate?garageId=${testGarageId}&plate=ABC123`));
    expect(unauthRes.status).toBe(401);

    // Missing plate parameter.
    const missingPlateRes = await api.fetch(new Request(`http://localhost/api/vehicles/by-plate?garageId=${testGarageId}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(missingPlateRes.status).toBe(400);

    // Unknown plate answers 200 with vehicle:null — the caller renders "not inside".
    const unknownRes = await api.fetch(new Request(`http://localhost/api/vehicles/by-plate?garageId=${testGarageId}&plate=UNKNOWN9`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(unknownRes.status).toBe(200);
    expect(((await unknownRes.json()) as any).vehicle).toBeNull();

    // A checked-in vehicle is returned by its normalized plate raw.
    await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: testGarageId, plateNumber: 'ل م ن 4321', plateRaw: 'لمن4321', type: 'hourly' })
    }), workerEnv);
    const foundRes = await api.fetch(new Request(`http://localhost/api/vehicles/by-plate?garageId=${testGarageId}&plate=${encodeURIComponent('لمن4321')}`, {
      headers: { 'Authorization': 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(foundRes.status).toBe(200);
    const foundBody = await foundRes.json() as any;
    expect(foundBody.success).toBe(true);
    expect(foundBody.vehicle.id).toBe('لمن4321');
    expect(foundBody.vehicle.status).toBe('inside');
  });

  // Entry-type correction (parked item #2, owner "go do all what is parked",
  // 2026-12-06): the entry type used to be frozen at check-in and the only
  // fix was delete + re-enter, which reset the entry time and let the
  // customer underpay. The new route switches the tariff while PRESERVING
  // the original entryTime, entrant-only, with an activity-log trail.
  describe('POST /api/vehicles/change-type', () => {
    const typeHeaders = { 'Content-Type': 'application/json', 'Authorization': `Bearer valid-garage-token-${testGarageId}` };

    async function checkInside(plateRaw: string, type: string, key: string) {
      const res = await api.fetch(new Request('http://localhost/api/vehicles/check-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer valid-garage-token-${testGarageId}`, 'x-idempotency-key': key },
        body: JSON.stringify({ garageId: testGarageId, plateNumber: plateRaw, plateRaw, type })
      }), workerEnv);
      expect(res.status).toBe(200);
      return vehicleField(plateRaw, 'entryTime');
    }

    for (const backend of VEHICLE_BACKENDS) {
    it(`lets the entrant switch the type while preserving the entry time and counters [${backend}]`, async () => {
      await useBackend(backend);
      const entryTimeBefore = await checkInside('TYP1001', 'hourly', 'typecheckin-1');
      const carsInsideBefore = await garageField('carsInside');

      const res = await api.fetch(new Request('http://localhost/api/vehicles/change-type', {
        method: 'POST',
        headers: { ...typeHeaders, 'x-idempotency-key': 'typechange-1' },
        body: JSON.stringify({ garageId: testGarageId, vehicleId: 'TYP1001', type: 'overnight' })
      }), workerEnv);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true });

      expect(await vehicleField('TYP1001', 'type')).toBe('overnight');
      // THE money rule: the original entry time is untouched.
      expect(await vehicleField('TYP1001', 'entryTime')).toEqual(entryTimeBefore);
      // Counters do not move — the type only defines the tariff.
      expect(await garageField('carsInside')).toBe(carsInsideBefore);
      // Audit trail exists with old and new type.
      const logEntry = await findActivityLog('entry_type_change');
      expect(logEntry).toMatchObject({ previousType: 'hourly', newType: 'overnight' });
    });

    it(`is a no-op success when the requested type equals the current type [${backend}]`, async () => {
      await useBackend(backend);
      await checkInside('TYP2002', 'hourly', 'typecheckin-2');
      const logsBefore = await countActivityLogs();
      const writesBefore = mockDb.documentWriteCount;
      const res = await api.fetch(new Request('http://localhost/api/vehicles/change-type', {
        method: 'POST',
        headers: typeHeaders,
        body: JSON.stringify({ garageId: testGarageId, vehicleId: 'TYP2002', type: 'hourly' })
      }), workerEnv);
      expect(res.status).toBe(200);
      if (backend === 'firestore') expect(mockDb.documentWriteCount).toBe(writesBefore);
      expect(await countActivityLogs()).toBe(logsBefore);
    });

    it(`rejects an unsupported type with 400 before any write [${backend}]`, async () => {
      await useBackend(backend);
      await checkInside('TYP3003', 'hourly', 'typecheckin-3');
      const writesBefore = mockDb.documentWriteCount;
      const res = await api.fetch(new Request('http://localhost/api/vehicles/change-type', {
        method: 'POST',
        headers: typeHeaders,
        body: JSON.stringify({ garageId: testGarageId, vehicleId: 'TYP3003', type: 'motorcycle' })
      }), workerEnv);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ success: false, error: 'INVALID_VEHICLE_TYPE' });
      if (backend === 'firestore') expect(mockDb.documentWriteCount).toBe(writesBefore);
      expect(await vehicleField('TYP3003', 'type')).toBe('hourly');
    });

    it(`denies legacy, peer, and admin callers — only the entrant account may correct the type [${backend}]`, async () => {
      await useBackend(backend);
      await seedVehicle({
        plateNumber: 'LEG TYPE 1',
        plateNumberRaw: 'LEGTYPE1',
        status: 'inside',
        type: 'hourly',
        enteredByUid: `garage-uid-${testGarageId}`,
        enteredByEntityId: testGarageId
      });

      // Legacy record without entrant role metadata — fail-closed 403.
      const legacyRes = await api.fetch(new Request('http://localhost/api/vehicles/change-type', {
        method: 'POST',
        headers: { ...typeHeaders, 'x-idempotency-key': 'legacy-type' },
        body: JSON.stringify({ garageId: testGarageId, vehicleId: 'LEGTYPE1', type: 'overnight' })
      }), workerEnv);
      expect(legacyRes.status).toBe(403);
      expect(await vehicleField('LEGTYPE1', 'type')).toBe('hourly');

      // Peer garage token — the entrant is someone else, 403.
      const peerRes = await api.fetch(new Request('http://localhost/api/vehicles/change-type', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid-garage-token-other-garage' },
        body: JSON.stringify({ garageId: testGarageId, vehicleId: 'LEGTYPE1', type: 'overnight' })
      }), workerEnv);
      expect(peerRes.status).toBe(403);

      // Admin — no role bypasses the entrant rule, 403.
      const adminRes = await api.fetch(new Request('http://localhost/api/vehicles/change-type', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid-admin-token' },
        body: JSON.stringify({ garageId: testGarageId, vehicleId: 'LEGTYPE1', type: 'overnight' })
      }), workerEnv);
      expect(adminRes.status).toBe(403);
    });

    it(`refuses a vehicle that already left with 409 and changes nothing [${backend}]`, async () => {
      await useBackend(backend);
      await seedVehicle({
        plateNumber: 'OUT TYPE 1',
        plateNumberRaw: 'OUTTYPE1',
        status: 'outside',
        type: 'hourly',
        enteredByUid: `garage-uid-${testGarageId}`,
        enteredByEntityId: testGarageId,
        enteredByRole: 'garage'
      });
      const res = await api.fetch(new Request('http://localhost/api/vehicles/change-type', {
        method: 'POST',
        headers: typeHeaders,
        body: JSON.stringify({ garageId: testGarageId, vehicleId: 'OUTTYPE1', type: 'overnight' })
      }), workerEnv);
      expect(res.status).toBe(409);
      expect(await vehicleField('OUTTYPE1', 'type')).toBe('hourly');
    });

    it(`replays the committed result for a repeated idempotency key [${backend}]`, async () => {
      await useBackend(backend);
      await checkInside('TYP4004', 'hourly', 'typecheckin-4');
      const headers = { ...typeHeaders, 'x-idempotency-key': 'typechange-replay' };
      const body = JSON.stringify({ garageId: testGarageId, vehicleId: 'TYP4004', type: 'overnight' });
      const first = await api.fetch(new Request('http://localhost/api/vehicles/change-type', { method: 'POST', headers, body }), workerEnv);
      expect(first.status).toBe(200);
      const replay = await api.fetch(new Request('http://localhost/api/vehicles/change-type', { method: 'POST', headers, body }), workerEnv);
      expect(replay.status).toBe(200);
      expect(await vehicleField('TYP4004', 'type')).toBe('overnight');
    });
    }
  });

});
