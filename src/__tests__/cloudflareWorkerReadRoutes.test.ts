import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { __resetAllAuthCachesForTests } from '../../server/authCache';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertDelegate } from '../../server/db/repos/delegates';
import { insertGarage } from '../../server/db/repos/garages';
import { insertSubscriber } from '../../server/db/repos/subscribers';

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

describe('CF4 — Cloudflare Worker Read-Heavy Business Routes', () => {
  const operatorToken = 'test-operator-token-32-chars-long!!';
  const workerEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };

  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
    // PR-F: reset auth caches between tests so each test sees a fresh
    // (uncached) auth flow.
    __resetAllAuthCachesForTests();
    mockDb.seed('garages/test-garage', {
      name: 'Summary Test Garage',
      hourlyRate: 10,
      overnightRate: 50,
      status: 'approved',
      dailyCapacity: 40
    });
  });

  // Ported from the removed /api/check-subscriber route tests (2026-11-21):
  // lookupSubscriber's precedence contract now lives on the live
  // /api/subscribers/add route, which uses it to reject duplicate plates.
  // Firebase erasure PR 2 batch 6: the add route is D1-only.
  async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>) {
    await insertGarage(db, { id: 'test-garage', name: 'Summary Test Garage', status: 'approved', dailyCapacity: 40 });
  }

  async function seedD1Subscriber(db: NonNullable<D1BackendTestState['db']>, id: string, plateNumber: string, plateNumberRaw: string) {
    await insertSubscriber(db, {
      garageId: 'test-garage',
      id,
      plateNumber,
      plateNumberRaw,
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      createdAt: new Date('2026-10-01T10:00:00.000Z').getTime(),
      extra: { phone: '01000000001' }
    });
  }

  it('subscriber add rejects a duplicate plate found via the canonical document id', async () => {
    const plateRaw = 'ABC123';
    const canonicalId = `plate_${Buffer.from(plateRaw).toString('base64url')}`;
    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db, canonicalId, 'ABC 123', plateRaw);
    d1State.db = db;

    const res = await api.fetch(new Request('http://localhost/api/subscribers/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        garageId: 'test-garage',
        subscriberData: { plateNumber: 'ABC 123', startDate: '2026-11-01', endDate: '2026-11-30' }
      })
    }));
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body.success).toBe(false);
  });

  it('subscriber add still finds a duplicate via the legacy plateNumberRaw fallback', async () => {
    // Same plate but stored under a non-canonical (legacy) document id.
    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db, 'legacy-raw', 'ABC 123', 'ABC123');
    d1State.db = db;

    const res = await api.fetch(new Request('http://localhost/api/subscribers/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        garageId: 'test-garage',
        subscriberData: { plateNumber: 'ABC 123', startDate: '2026-11-01', endDate: '2026-11-30' }
      })
    }));
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body.success).toBe(false);
  });

  it('subscriber add still finds a duplicate via the formatted plateNumber fallback', async () => {
    // Legacy doc whose plateNumberRaw differs but formatted plate matches.
    const db = createTestD1();
    await seedD1Garage(db);
    await seedD1Subscriber(db, 'legacy-formatted', 'ABC 123', 'DIFFERENT');
    d1State.db = db;

    const res = await api.fetch(new Request('http://localhost/api/subscribers/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        garageId: 'test-garage',
        subscriberData: { plateNumber: 'ABC 123', startDate: '2026-11-01', endDate: '2026-11-30' }
      })
    }));
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body.success).toBe(false);
  });

  it('subscriber add creates the deterministic canonical document when no duplicate exists', async () => {
    const plateRaw = 'XYZ999';
    const canonicalId = `plate_${Buffer.from(plateRaw).toString('base64url')}`;
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;

    const res = await api.fetch(new Request('http://localhost/api/subscribers/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({
        garageId: 'test-garage',
        subscriberData: { plateNumber: 'XYZ 999', startDate: '2026-11-01', endDate: '2026-11-30', ownerName: 'Owner', phone: '01000000004' }
      })
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.id).toBe(canonicalId);

    const stored = await db.prepare('SELECT plateNumber, plateNumberRaw FROM subscribers WHERE id = ?').bind(canonicalId).first() as any;
    expect(stored).toMatchObject({ plateNumber: 'XYZ 999', plateNumberRaw: plateRaw });
  });

  it('GET /api/admin/delegates returns paginated delegates without PIN fields', async () => {
    // Firebase erasure PR 2 (2026-12-08): the delegates list route is D1-only.
    const db = createTestD1();
    const T0 = new Date('2026-10-01').getTime();
    await insertDelegate(db, {
      id: 'del-1', name: 'Delegate One', phone: '01011112222', status: 'active',
      createdAt: T0, updatedAt: T0, activeSessionIds: null,
      extra: { pinHash: 'hash' }
    });
    await insertDelegate(db, {
      id: 'del-2', name: 'Delegate Two', phone: '01099998888', status: 'active',
      createdAt: T0 + 86_400_000, updatedAt: T0 + 86_400_000, activeSessionIds: null,
      extra: { pinHash: 'hash' }
    });
    d1State.db = db;

    const res = await api.fetch(new Request('http://localhost/api/admin/delegates?limit=10', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), workerEnv);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.delegates).toHaveLength(2);
    // Ordered by createdAt desc — Delegate Two first
    expect(body.delegates[0]).toMatchObject({ name: 'Delegate Two' });
    expect(body.delegates[1]).toMatchObject({ name: 'Delegate One' });
    // PIN fields must be stripped
    expect(body.delegates[0]).not.toHaveProperty('pin');
    expect(body.delegates[0]).not.toHaveProperty('pinHash');
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
    // Perf audit F1: the duplicated `items` alias is no longer sent.
    expect(body.items).toBeUndefined();
  });

});
