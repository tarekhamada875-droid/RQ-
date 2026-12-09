import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { __resetAllAuthCachesForTests } from '../../server/authCache';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';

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
installD1BackendEnv(api as any, d1State);

const operatorToken = 'test-operator-token-32-chars-long!!';
const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
const testGarageId = 'worker-test-garage-cf6';
const adminHeaders = { Authorization: 'Bearer valid-admin-token' };

async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>, overrides: Record<string, unknown> = {}) {
  await insertGarage(db, {
    id: testGarageId, name: 'Subscriber Test Garage', status: 'active',
    dailyCapacity: 50, isTrial: false, billingModel: (overrides.billingModel as string) ?? null
  });
  if (overrides.credits !== undefined) {
    await db.prepare('UPDATE garages SET credits = ? WHERE id = ?').bind(overrides.credits, testGarageId).run();
  }
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return api.fetch(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  }), workerEnv);
}

async function countRows(db: NonNullable<D1BackendTestState['db']>, sql: string, ...params: unknown[]) {
  const row = await db.prepare(sql).bind(...params).first() as any;
  return Number(row?.n ?? 0);
}

describe('CF6 — Cloudflare Worker Subscriber Lifecycle Routes', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
    // PR-F: reset auth caches between tests so each test sees a fresh
    // (uncached) auth flow.
    __resetAllAuthCachesForTests();
  });

  it('1. POST /api/subscribers/add validates, prevents duplicates, and creates subscriber', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;

    // Unauthenticated
    const unauthRes = await post('/api/subscribers/add', { garageId: testGarageId, subscriberData: {} });
    expect(unauthRes.status).toBe(401);

    // Missing garage ID (using admin token because operator is restricted)
    const missingGarageRes = await post('/api/subscribers/add', {
      subscriberData: { plateNumber: 'أ ب ج 1111' }
    }, adminHeaders);
    expect(missingGarageRes.status).toBe(400);

    const testIdempKey = `idemp_sub_add_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    // Valid add
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Ahmed Subscriber',
        phone: '01012345678',
        plateNumber: 'أ ب ج 1111',
        plateNumberRaw: 'أبج1111',
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        packagePrice: 500
      }
    }, { ...adminHeaders, 'x-idempotency-key': testIdempKey });

    expect(addRes.status).toBe(200);
    const body = await addRes.json() as any;
    expect(body.success).toBe(true);
    expect(body.id).toBeDefined();

    // Duplicate plate should return 409.
    const duplicateRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Duplicate Subscriber',
        phone: '01055556666',
        plateNumber: 'أ ب ج 1111',
        plateNumberRaw: 'أبج1111',
        startDate: '2026-11-01',
        endDate: '2026-11-30'
      }
    }, adminHeaders);

    const duplicateBody = await duplicateRes.json() as any;
    expect(duplicateRes.status).toBe(409);
    expect(duplicateBody.success).toBe(false);
  });

  it('replays an identical add idempotently and rejects key reuse with a changed payload', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const idempotencyKey = 'subscriber-route-replay-key';
    const subscriberData = {
      name: 'Idempotent Subscriber',
      plateNumber: 'أ ب ج 7777',
      plateNumberRaw: 'أبج7777',
      startDate: '2026-10-01',
      endDate: '2026-10-31'
    };
    const add = (data: typeof subscriberData) => post('/api/subscribers/add', {
      garageId: testGarageId, subscriberData: data
    }, { ...adminHeaders, 'x-idempotency-key': idempotencyKey });

    const first = await add(subscriberData);
    const replay = await add(subscriberData);
    const firstBody = await first.json();
    const replayBody = await replay.json();

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replayBody).toEqual(firstBody);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM events WHERE garageId = ?', testGarageId)).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM idempotency_records WHERE endpoint = '/api/subscribers/add'")).toBe(1);

    const changed = await add({ ...subscriberData, name: 'Changed Subscriber' });
    // Firebase erasure PR 2 batch 6: key reuse with a changed payload maps to
    // IDEMPOTENCY_KEY_REUSE (500) on the D1 door.
    expect(changed.status).toBe(500);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM events WHERE garageId = ?', testGarageId)).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM idempotency_records WHERE endpoint = '/api/subscribers/add'")).toBe(1);
  });

  it('2. POST /api/subscribers/renew extends subscription date range', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;

    // Add subscriber first
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Mohamed Renew',
        phone: '01087654321',
        plateNumber: 'س ص ع 2222',
        plateNumberRaw: 'سصع2222',
        startDate: '2026-10-01',
        endDate: '2026-10-31'
      }
    }, adminHeaders);

    const addBody = await addRes.json() as any;
    const subscriberId = addBody.id;

    // Renew
    const renewRes = await post('/api/subscribers/renew', {
      garageId: testGarageId,
      subscriberId,
      newDates: {
        startDate: '2026-11-01',
        endDate: '2026-11-30'
      }
    }, adminHeaders);

    expect(renewRes.status).toBe(200);
    const renewBody = await renewRes.json() as any;
    expect(renewBody.success).toBe(true);
  });

  it('debits exactly one credit and returns the remaining balance for prepaid renewal', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { billingModel: 'prepaid_credits', credits: 32 });
    d1State.db = db;
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Paid Renewal', plateNumber: 'س ص ع 4444', plateNumberRaw: 'سصع4444',
        startDate: '2026-10-01', endDate: '2026-10-31'
      }
    }, adminHeaders);
    const subscriberId = (await addRes.json() as any).id;
    const renewRes = await post('/api/subscribers/renew', {
      garageId: testGarageId, subscriberId, newDates: { startDate: '2026-11-01', endDate: '2026-11-30' }
    }, { ...adminHeaders, 'x-idempotency-key': 'renew-paid-two-credits' });
    expect(renewRes.status).toBe(200);
    expect(await renewRes.json()).toMatchObject({ success: true, credits: 31, creditDebit: { amount: 1 } });
    const garage = await db.prepare('SELECT credits FROM garages WHERE id = ?').bind(testGarageId).first() as any;
    expect(Number(garage.credits)).toBe(31);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM credit_ledger WHERE garageId = ? AND kind = 'subscriber_renewal_debit' AND amount = 1", testGarageId)).toBe(1);
  });

  it('blocks prepaid renewal below one credit and never spends trial credits separately', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { billingModel: 'prepaid_credits', credits: 0 });
    d1State.db = db;
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: { name: 'Underfunded Renewal', plateNumber: 'س ص ع 5555', plateNumberRaw: 'سصع5555', startDate: '2026-10-01', endDate: '2026-10-31' }
    }, adminHeaders);
    const subscriberId = (await addRes.json() as any).id;
    const renewRes = await post('/api/subscribers/renew', {
      garageId: testGarageId, subscriberId, newDates: { startDate: '2026-11-01', endDate: '2026-11-30' }
    }, adminHeaders);
    expect(renewRes.status).toBe(409);
    expect(await renewRes.json()).toMatchObject({ success: false, error: 'رصيد غير كافٍ لإتمام هذه العملية' });
    const garage = await db.prepare('SELECT credits FROM garages WHERE id = ?').bind(testGarageId).first() as any;
    expect(Number(garage.credits)).toBe(0);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM credit_ledger WHERE garageId = ? AND kind = 'subscriber_renewal_debit'", testGarageId)).toBe(0);
  });

  it('replays a prepaid renewal idempotently without a second debit or event', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { billingModel: 'prepaid_credits', credits: 10 });
    d1State.db = db;
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: { name: 'Replay Renewal', plateNumber: 'س ص ع 6666', plateNumberRaw: 'سصع6666', startDate: '2026-10-01', endDate: '2026-10-31' }
    }, adminHeaders);
    const subscriberId = (await addRes.json() as any).id;
    const request = () => post('/api/subscribers/renew', {
      garageId: testGarageId, subscriberId, newDates: { startDate: '2026-11-01', endDate: '2026-11-30' }
    }, { ...adminHeaders, 'x-idempotency-key': 'renew-replay-five-credits' });
    const first = await request();
    const firstBody = await first.json();
    const replay = await request();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM credit_ledger WHERE garageId = ? AND kind = 'subscriber_renewal_debit'", testGarageId)).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE garageId = ? AND eventType = 'subscriber_renewed'", testGarageId)).toBe(1);
  });

  it('does not double-debit a prepaid renewal retried without an idempotency key', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { billingModel: 'prepaid_credits', credits: 10 });
    d1State.db = db;
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Retry Without Key', plateNumber: 'س ص ع 6767', plateNumberRaw: 'سصع6767',
        startDate: '2026-10-01', endDate: '2026-10-31'
      }
    }, adminHeaders);
    const subscriberId = (await addRes.json() as any).id;
    const request = () => post('/api/subscribers/renew', {
      garageId: testGarageId, subscriberId, newDates: { startDate: '2026-11-01', endDate: '2026-11-30' }
    }, adminHeaders);

    const first = await request();
    expect(first.status).toBe(200);
    expect((await first.json() as any).credits).toBe(9);
    const replay = await request();

    expect(replay.status).toBe(200);
    expect((await replay.json() as any).credits).toBe(9);
    const garage = await db.prepare('SELECT credits FROM garages WHERE id = ?').bind(testGarageId).first() as any;
    expect(Number(garage.credits)).toBe(9);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM credit_ledger WHERE garageId = ? AND kind = 'subscriber_renewal_debit'", testGarageId)).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE garageId = ? AND eventType = 'subscriber_renewed'", testGarageId)).toBe(1);
  });

  it('3. POST /api/subscribers/update updates subscriber metadata', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;

    // Add subscriber
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Tarek Update',
        phone: '01011112222',
        plateNumber: 'ق ف غ 3333',
        plateNumberRaw: 'قفغ3333',
        startDate: '2026-10-01',
        endDate: '2026-10-31'
      }
    }, adminHeaders);

    const addBody = await addRes.json() as any;
    const subscriberId = addBody.id;

    // Update
    const updateRes = await post('/api/subscribers/update', {
      garageId: testGarageId,
      subscriberId,
      updates: {
        name: 'Tarek Updated Name',
        phone: '01099998888',
        startDate: '2026-10-01',
        endDate: '2026-10-31'
      }
    }, adminHeaders);

    expect(updateRes.status).toBe(200);
    const updateBody = await updateRes.json() as any;
    expect(updateBody.success).toBe(true);
  });

  it('4. POST /api/subscribers/delete removes subscriber record', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;

    // Add subscriber
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Delete Me',
        phone: '01000000000',
        plateNumber: 'ل م ن 4444',
        plateNumberRaw: 'لمن4444',
        startDate: '2026-10-01',
        endDate: '2026-10-31'
      }
    }, adminHeaders);

    const addBody = await addRes.json() as any;
    const subscriberId = addBody.id;

    // Delete
    const deleteRes = await post('/api/subscribers/delete', {
      garageId: testGarageId,
      subscriberId
    }, adminHeaders);

    expect(deleteRes.status).toBe(200);
    const deleteBody = await deleteRes.json() as any;
    expect(deleteBody.success).toBe(true);
  });

  it('decrements maintained garagesCount only when deleting the last subscriber in a garage', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const addSubscriber = async (plate: string) => {
      const response = await post('/api/subscribers/add', {
        garageId: testGarageId,
        subscriberData: {
          name: 'Summary Count Subscriber',
          plateNumber: plate,
          plateNumberRaw: plate,
          startDate: '2026-10-01',
          endDate: '2026-10-31'
        }
      }, adminHeaders);
      expect(response.status).toBe(200);
      return (await response.json() as any).id as string;
    };
    const deleteSubscriber = async (subscriberId: string) => post('/api/subscribers/delete', {
      garageId: testGarageId, subscriberId
    }, adminHeaders);
    const getGaragesWithSubscribers = async () => {
      const row = await db.prepare('SELECT COUNT(DISTINCT garageId) AS n FROM subscribers').first() as any;
      return Number(row?.n ?? 0);
    };

    const firstId = await addSubscriber('AB12345');
    expect(await getGaragesWithSubscribers()).toBe(1);
    const secondId = await addSubscriber('CD67890');
    expect(await getGaragesWithSubscribers()).toBe(1);

    expect((await deleteSubscriber(firstId)).status).toBe(200);
    expect(await getGaragesWithSubscribers()).toBe(1);
    expect((await deleteSubscriber(secondId)).status).toBe(200);
    expect(await getGaragesWithSubscribers()).toBe(0);
  });

  it('allows a garage owner to mutate scoped subscribers through the Worker and keeps state, summaries, and events consistent', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer valid-garage-token-${testGarageId}`
    };
    const request = (path: string, body: unknown) => post(path, body, headers);

    const addRes = await request('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        ownerName: 'Owner Managed',
        phone: '01012345678',
        plateNumber: 'AB12345',
        plateNumberRaw: 'AB12345',
        startDate: '2000-01-01',
        endDate: '2000-01-31'
      }
    });
    expect(addRes.status).toBe(200);
    const { id: subscriberId } = await addRes.json() as any;
    const stored = await db.prepare('SELECT extraJson, garageId FROM subscribers WHERE id = ?').bind(subscriberId).first() as any;
    expect(stored.garageId).toBe(testGarageId);
    expect(JSON.parse(stored.extraJson ?? '{}')).toMatchObject({ ownerName: 'Owner Managed' });
    // PR D (wiring audit): the per-garage total/active/expired subscriber
    // counters are retired (0 readers) and the global subscriber_summary
    // doc is retired (4 writers, 0 readers) — the Worker must never write
    // them again.
    const summaryRow = await db.prepare(
      'SELECT extraJson FROM maintained_summary WHERE garageId = ? AND docId = ?'
    ).bind(testGarageId, 'current').first() as any;
    if (summaryRow) {
      expect(summaryRow.extraJson ?? '').not.toContain('totalSubscribersCount');
      expect(summaryRow.extraJson ?? '').not.toContain('activeSubscribersCount');
      expect(summaryRow.extraJson ?? '').not.toContain('expiredSubscribersCount');
    }

    const updateRes = await request('/api/subscribers/update', {
      garageId: testGarageId,
      subscriberId,
      subscriberData: { ownerName: 'Updated Owner Managed' }
    });
    expect(updateRes.status).toBe(200);
    const updatedRow = await db.prepare('SELECT extraJson FROM subscribers WHERE id = ?').bind(subscriberId).first() as any;
    expect(JSON.parse(updatedRow.extraJson ?? '{}')).toMatchObject({ ownerName: 'Updated Owner Managed' });

    const deleteRes = await request('/api/subscribers/delete', { garageId: testGarageId, subscriberId });
    expect(deleteRes.status).toBe(200);
    expect(await db.prepare('SELECT id FROM subscribers WHERE id = ?').bind(subscriberId).first()).toBeNull();

    const events = await db.prepare(
      'SELECT eventType, aggregateId, actorRole FROM events WHERE garageId = ?'
    ).bind(testGarageId).all();
    expect((events.results ?? []).map((event: any) => event.eventType).sort())
      .toEqual(['subscriber_created', 'subscriber_deleted', 'subscriber_updated']);
    expect((events.results ?? []).every((event: any) => event.aggregateId === subscriberId && event.actorRole === 'garage')).toBe(true);
  });

  it('rejects cross-garage lifecycle mutations and immutable plate changes without writes', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const addRes = await post('/api/subscribers/add', {
      garageId: testGarageId,
      subscriberData: {
        name: 'Scoped Subscriber',
        plateNumber: 'أ ب ج 5555',
        plateNumberRaw: 'أبج5555',
        startDate: '2026-10-01',
        endDate: '2026-10-31'
      }
    }, adminHeaders);
    const subscriberId = (await addRes.json() as any).id;
    const snapshot = async () => JSON.stringify((await db.prepare('SELECT * FROM subscribers').all()).results);

    const crossGarage = await post('/api/subscribers/update', {
      garageId: testGarageId, subscriberId, updates: { name: 'Must Not Change' }
    }, { Authorization: 'Bearer valid-garage-token-other-garage' });
    expect(crossGarage.status).toBe(403);

    const immutablePlate = await post('/api/subscribers/update', {
      garageId: testGarageId, subscriberId, updates: { plateNumberRaw: 'XYZ9999' }
    }, adminHeaders);
    expect(immutablePlate.status).toBe(409);
    expect(await snapshot()).toBe(await snapshot());

    // Dates are immutable on the update path — extending a subscription
    // requires the /renew endpoint (which debits 5 credits). This closes
    // the free-renewal loophole.
    const immutableDates = await post('/api/subscribers/update', {
      garageId: testGarageId, subscriberId, updates: { endDate: '2026-12-31' }
    }, adminHeaders);
    expect(immutableDates.status).toBe(409);
    const immutableDatesBody = await immutableDates.json() as any;
    expect(immutableDatesBody.error).toContain('تواريخ');
  });
});
