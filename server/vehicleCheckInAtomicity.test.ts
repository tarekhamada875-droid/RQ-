/**
 * Check-in atomicity — the write-door contract after the owner's glitch
 * report (2026-12-14): a car landed inside without its credit debit, and
 * the next check-in appeared to deduct both at once. Root cause: the old
 * door wrote each statement sequentially, so an interrupted attempt left a
 * stale idempotency claim whose empty cached result made the route answer
 * success:{} — the client then showed the car inside with no balance
 * change. The door now commits the debit, ledger, vehicle, counters,
 * daily stats, maintained summaries and the idempotency result as ONE
 * atomic D1 batch, and self-heals stale claims without double-debiting.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from './workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from './workerTestD1';
import { createTestD1 } from './db/testD1';
import { upsertSession, upsertSessionIndex } from './db/repos/sessions';
import { hashSessionId } from './auth/sessionMarkers';
import { idempotencyRecordId, claimIdempotencyRecord } from './db/repos/idempotency';
import { debitCreditsGuarded } from './db/repos/garages';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

import { api } from './api';
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const garageId = 'atomic-checkin-garage';
const device = { token: `valid-garage-token-${garageId}`, uid: `garage-uid-${garageId}` };
const sessionId = `test-active-garage-${garageId}`;

async function seedSession(db: NonNullable<D1BackendTestState['db']>): Promise<void> {
  const now = Date.now();
  await upsertSession(db, {
    role: 'garage',
    uid: device.uid,
    sessionId,
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: now,
    createdAt: now,
    updatedAt: now
  });
  await upsertSessionIndex(db, {
    id: hashSessionId(`${device.uid}:${sessionId}`),
    uid: device.uid,
    sessionHash: hashSessionId(sessionId),
    role: 'garage',
    entityCollection: 'garages',
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: now,
    updatedAt: now
  });
}

async function seedFixture(db: NonNullable<D1BackendTestState['db']>): Promise<void> {
  const now = Date.now();
  await db.prepare(
    `INSERT INTO garages (id, name, billingModel, credits, hourlyRate, carsInside, todayCount, todayRevenue, updatedAt)
     VALUES (?, ?, 'prepaid_credits', 10, 10, 0, 0, 0, ?)`
  ).bind(garageId, 'Atomic Garage', now).run();
  await db.prepare(
    `INSERT INTO maintained_summary (garageId, docId, schemaVersion, garageIdValue, carsInside, updatedAt)
     VALUES (?, 'current', 1, ?, 0, ?)`
  ).bind(garageId, garageId, now).run();
  await seedSession(db);
}

const post = (plateRaw: string, idempotencyKey: string) => api.fetch(new Request('http://localhost/api/vehicles/check-in', {
  method: 'POST',
  headers: { Authorization: `Bearer ${device.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ garageId, plateNumber: plateRaw, plateRaw, type: 'hourly', idempotencyKey })
}), { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' });

const ledgerRows = async (db: NonNullable<D1BackendTestState['db']>, key: string) =>
  (await db.prepare(
    `SELECT id, amount, balanceBefore, balanceAfter FROM credit_ledger WHERE garageId = ? AND idempotencyKey = ? AND reason = 'regular_vehicle_entry'`
  ).bind(garageId, key).all()).results ?? [];

const credits = async (db: NonNullable<D1BackendTestState['db']>) =>
  Number((await db.prepare('SELECT credits FROM garages WHERE id = ?').bind(garageId).first())?.credits);

const seedLeakedDebitLedgerRow = async (
  db: NonNullable<D1BackendTestState['db']>,
  idempotencyKey: string
): Promise<void> => {
  const now = Date.now();
  await db.prepare(
    `INSERT INTO credit_ledger (id, garageId, kind, amount, balanceBefore, balanceAfter, actorUid, actorRole, reason, occurredAt, idempotencyKey, source, createdAt)
     VALUES (?, ?, 'debit', 1, 10, 9, ?, 'garage', 'regular_vehicle_entry', ?, ?, 'vehicle_check_in', ?)`
  ).bind(`leaked-${idempotencyKey}`, garageId, device.uid, new Date(now).toISOString(), idempotencyKey, now).run();
};

describe('check-in atomicity (owner bug report 2026-12-14)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('deducts exactly one credit, lands the car inside, and serves the retry from the cached result', async () => {
    const db = createTestD1();
    await seedFixture(db);
    d1State.db = db;

    const res = await post('ATOM1', 'atomic-key-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.credits).toBe(9);
    expect(body.data.carsInside).toBe(1);

    expect(await credits(db)).toBe(9);
    expect((await ledgerRows(db, 'atomic-key-1')).length).toBe(1);

    const vehicle = await db.prepare('SELECT status FROM vehicles WHERE garageId = ? AND id = ?').bind(garageId, 'ATOM1').first();
    expect(vehicle).toMatchObject({ status: 'inside' });

    const idempotencyId = idempotencyRecordId('atomic-key-1', '/api/vehicles/check-in', device.uid);
    const saved = await db.prepare('SELECT resultJson FROM idempotency_records WHERE id = ?').bind(idempotencyId).first();
    expect(saved).not.toBeNull();
    expect(JSON.parse(String(saved?.resultJson))).toMatchObject({ credits: 9 });

    const retry = await post('ATOM1', 'atomic-key-1');
    expect(retry.status).toBe(200);
    const retryBody = await retry.json();
    expect(retryBody).toMatchObject({ success: true, data: { credits: 9, carsInside: 1 } });
    expect(await credits(db)).toBe(9);
    expect((await ledgerRows(db, 'atomic-key-1')).length).toBe(1);
  });

  it('self-heals an interrupted attempt that committed only the claim (no double debit)', async () => {
    const db = createTestD1();
    await seedFixture(db);
    d1State.db = db;

    // Simulate the interruption: the claim committed, then the worker died
    // before the atomic batch — nothing else was written.
    await claimIdempotencyRecord(db, {
      idempotencyKey: 'atomic-key-2',
      endpoint: '/api/vehicles/check-in',
      actorUid: device.uid,
      requestFingerprint: null
    });

    const res = await post('ATOM2', 'atomic-key-2');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.credits).toBe(9);
    expect(body.data.carsInside).toBe(1);

    expect(await credits(db)).toBe(9);
    expect((await ledgerRows(db, 'atomic-key-2')).length).toBe(1);
    const vehicle = await db.prepare('SELECT status FROM vehicles WHERE garageId = ? AND id = ?').bind(garageId, 'ATOM2').first();
    expect(vehicle).toMatchObject({ status: 'inside' });
  });

  it('self-heals an interrupted attempt that leaked a standalone debit (adopts the ledger receipt, never debits twice)', async () => {
    const db = createTestD1();
    await seedFixture(db);
    d1State.db = db;

    // Legacy partial state: the pre-batch door committed the claim, the
    // guarded debit and its ledger row, then died before landing the car.
    await claimIdempotencyRecord(db, {
      idempotencyKey: 'atomic-key-3',
      endpoint: '/api/vehicles/check-in',
      actorUid: device.uid,
      requestFingerprint: null
    });
    const guarded = await debitCreditsGuarded(db, garageId, 1);
    expect(guarded).toMatchObject({ ok: true, balanceAfter: 9 });
    await seedLeakedDebitLedgerRow(db, 'atomic-key-3');
    expect(await credits(db)).toBe(9);

    const res = await post('ATOM3', 'atomic-key-3');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.credits).toBe(9);
    expect(body.data.carsInside).toBe(1);

    expect(await credits(db)).toBe(9);
    expect((await ledgerRows(db, 'atomic-key-3')).length).toBe(1);
  });

  it('reports ALREADY_INSIDE when the interrupted attempt already landed the car', async () => {
    const db = createTestD1();
    await seedFixture(db);
    d1State.db = db;

    // Legacy partial state: claim + debit + vehicle committed, counters and
    // the idempotency result did not.
    await claimIdempotencyRecord(db, {
      idempotencyKey: 'atomic-key-4',
      endpoint: '/api/vehicles/check-in',
      actorUid: device.uid,
      requestFingerprint: null
    });
    await debitCreditsGuarded(db, garageId, 1);
    await seedLeakedDebitLedgerRow(db, 'atomic-key-4');
    const now = Date.now();
    await db.prepare(
      `INSERT INTO vehicles (garageId, id, plateNumber, plateNumberRaw, status, type, entryTime, enteredByUid, enteredByEntityId, enteredByRole)
       VALUES (?, ?, ?, ?, 'inside', 'hourly', ?, ?, ?, 'garage')`
    ).bind(garageId, 'ATOM4', 'ATOM 4', 'ATOM4', now, device.uid, garageId).run();

    const res = await post('ATOM4', 'atomic-key-4');
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.vehicle).toBeTruthy();
    expect(await credits(db)).toBe(9);
    expect((await ledgerRows(db, 'atomic-key-4')).length).toBe(1);
  });

  it('aborts the whole batch on a lost insufficient-credits race (no car without its debit)', async () => {
    const db = createTestD1();
    await seedFixture(db);
    d1State.db = db;

    // Drain the balance between the door's read and its batch by pointing
    // the garage at 0 credits — the trigger must abort the batch so no car
    // lands inside without a debit.
    await db.prepare('UPDATE garages SET credits = 0 WHERE id = ?').bind(garageId).run();

    const res = await post('ATOM5', 'atomic-key-5');
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.success).toBe(false);

    const vehicle = await db.prepare('SELECT id FROM vehicles WHERE garageId = ? AND id = ?').bind(garageId, 'ATOM5').first();
    expect(vehicle).toBeNull();
    expect(await credits(db)).toBe(0);
    expect((await ledgerRows(db, 'atomic-key-5')).length).toBe(0);
  });
});
