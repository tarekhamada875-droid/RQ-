import { describe, expect, it, beforeEach, vi } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertDelegate } from '../../server/db/repos/delegates';
import { insertGarage } from '../../server/db/repos/garages';
import { upsertVehicle } from '../../server/db/repos/vehicles';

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

const tokens = {
  admin: 'valid-admin-token',
  delegate: 'valid-delegate-token',
  garage: 'valid-garage-token-garage-a'
} as const;

async function call(path: string, token: string, init: RequestInit = {}) {
  return api.fetch(new Request(`http://localhost${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(init.headers || {})
    }
  }));
}

describe('Worker Route Parity Suite', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
    mockDb.seed('garages/garage-a', {
      id: 'garage-a',
      name: 'Garage Alpha',
      balance: 1000,
      balanceExpiry: new Date(Date.now() + 86400000).toISOString(),
      dailyCapacity: 50,
      totalReferralRewardDays: 3,
      carsInside: 5
    });
    mockDb.seed('garages/garage-b', {
      id: 'garage-b',
      name: 'Garage Beta',
      balance: 500,
      carsInside: 2
    });
  });

  describe('0. Delegate dashboard replacement', () => {
    it('serves the scoped dashboard through Hono without exposing PIN fields', async () => {
      // Firebase erasure PR 2 (2026-12-08): the dashboard routes are D1-only.
      // The retired recharge_requests section no longer exists.
      const db = createTestD1();
      const now = Date.now();
      await insertDelegate(db, {
        id: 'delegate-a', name: 'Delegate A', phone: '01000000000', status: null,
        totalCommissionEarned: 0, totalRechargedAmount: 0,
        currentSessionId: 'test-active-delegate', activeSessionIds: ['test-active-delegate'],
        createdAt: now, updatedAt: now
      });
      await insertGarage(db, {
        id: 'created-garage', name: 'Created Garage', status: 'active',
        createdByDelegateId: 'delegate-a', referrerId: null, createdAt: now, updatedAt: now
      });
      await insertGarage(db, {
        id: 'referred-garage', name: 'Referred Garage', status: 'active',
        createdByDelegateId: null, referrerId: 'delegate-a', createdAt: now + 1, updatedAt: now + 1
      });
      d1State.db = db;

      const response = await call('/api/delegates/dashboard', 'valid-delegate-token-delegate-a');

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ success: true, delegate: { id: 'delegate-a', name: 'Delegate A' } });
      expect(body.delegate).not.toHaveProperty('pin');
      expect(body.garages).toHaveLength(2);
      expect(body.garages.every((garage: Record<string, unknown>) => !('pin' in garage))).toBe(true);
      expect(body).not.toHaveProperty('requests');
    });
  });

  describe('0.1. Retired trial decision workflow', () => {
    it('rejects the old route without writing a garage or activity log', async () => {
      const response = await call('/api/garages/trial-decision', tokens.garage, {
        method: 'POST', body: JSON.stringify({ garageId: 'garage-a', trialDecision: 'continued' })
      });
      // Removed routes now fall through to the standard not-found response.
      expect(response.status).toBe(404);
      expect(mockDb.records.get('garages/garage-a')).not.toHaveProperty('trialDecision');
      expect([...mockDb.records.keys()].some((path) => path.startsWith('activity_logs/'))).toBe(false);
    });
  });

  describe('3. Delegate Management', () => {
    it('allows admin to create delegate and enforces unsettled commission guard on delete', async () => {
      // Firebase erasure PR 2 batch 6: the delegate write routes are D1-only.
      const db = createTestD1();
      d1State.db = db;

      const createRes = await call('/api/delegates/create', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({
          name: 'مندوب القاهرة',
          phone: '01234567890',
          pin: '99887'
        })
      });
      expect(createRes.status).toBe(200);
      const delId = (await createRes.json()).id;
      const initialPinRow = await db.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ?').bind(delId).first() as any;
      const initialLookupHash = initialPinRow.pinLookupHash as string;
      const initialReservation = await db.prepare('SELECT entityType, entityId FROM pin_reservations WHERE id = ?').bind(initialLookupHash).first() as any;
      expect(initialReservation).toMatchObject({ entityType: 'delegates', entityId: delId });

      const pinOwnerRes = await call('/api/delegates/create', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({ name: 'Other PIN Owner', pin: '88776' })
      });
      expect(pinOwnerRes.status).toBe(200);
      const rejectedCombinedUpdate = await call('/api/delegates/update', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({ id: delId, commissionRate: 99, pin: '88776' })
      });
      expect(rejectedCombinedUpdate.status).toBe(400);
      const afterRejectedRow = await db.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ?').bind(delId).first() as any;
      expect(afterRejectedRow.pinLookupHash).toBe(initialLookupHash);

      const updateRes = await call('/api/delegates/update', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({ id: delId, pin: '77665' })
      });
      expect(updateRes.status).toBe(200);
      const updatedPinRow = await db.prepare('SELECT pinLookupHash FROM private_pins WHERE id = ?').bind(delId).first() as any;
      const updatedLookupHash = updatedPinRow.pinLookupHash as string;
      expect(updatedLookupHash).not.toBe(initialLookupHash);
      expect(await db.prepare('SELECT id FROM pin_reservations WHERE id = ?').bind(initialLookupHash).first()).toBeNull();
      const updatedReservation = await db.prepare('SELECT entityType, entityId FROM pin_reservations WHERE id = ?').bind(updatedLookupHash).first() as any;
      expect(updatedReservation).toMatchObject({ entityType: 'delegates', entityId: delId });
      await db.prepare(
        'INSERT INTO pin_reservations (id, lookupHash, entityType, entityId, updatedAt) VALUES (?, ?, ?, ?, ?)'
      ).bind('foreign-hash', 'foreign-hash', 'delegates', delId, Date.now()).run();

      // Seed unsettled commission -> delete must be blocked with 409
      await db.prepare('UPDATE delegates SET totalRechargedAmount = 500 WHERE id = ?').bind(delId).run();
      const deleteBlocked = await call('/api/delegates/delete', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({ id: delId })
      });
      expect(deleteBlocked.status).toBe(409);
      expect(await deleteBlocked.json()).toMatchObject({
        success: false,
        error: 'DELEGATE_HAS_UNSETTLED_COMMISSION',
        unsettledCycleTotal: 500
      });

      // Clear unsettled commission -> delete succeeds
      await db.prepare('UPDATE delegates SET totalRechargedAmount = 0 WHERE id = ?').bind(delId).run();
      const deleteSuccess = await call('/api/delegates/delete', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({ id: delId })
      });
      expect(deleteSuccess.status).toBe(200);
      expect(await db.prepare('SELECT id FROM private_pins WHERE id = ?').bind(delId).first()).toBeNull();
      expect(await db.prepare('SELECT id FROM pin_reservations WHERE id = ?').bind(updatedLookupHash).first()).toBeNull();
      expect(await db.prepare('SELECT id FROM pin_reservations WHERE id = ?').bind('foreign-hash').first()).not.toBeNull();
    });

    it('settles a delegate cycle atomically and replays the same idempotency result', async () => {
      // Firebase erasure PR 2 (2026-12-08): settle-account is D1-only.
      const db = createTestD1();
      const now = Date.now();
      await insertDelegate(db, {
        id: 'settle-delegate', name: 'Settle Delegate', phone: '01000000001', status: null,
        totalCommissionEarned: 0, totalRechargedAmount: 125, createdAt: now, updatedAt: now
      });
      d1State.db = db;

      const payload = { id: 'settle-delegate', idempotencyKey: 'delegate-settlement-key' };
      const first = await call('/api/delegates/settle-account', tokens.admin, {
        method: 'POST', body: JSON.stringify(payload)
      });
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toMatchObject({ success: true, previousRechargedAmount: 125 });
      const settledRow = await db.prepare('SELECT totalRechargedAmount FROM delegates WHERE id = ?').bind('settle-delegate').first() as any;
      expect(Number(settledRow.totalRechargedAmount)).toBe(0);

      const replay = await call('/api/delegates/settle-account', tokens.admin, {
        method: 'POST', body: JSON.stringify(payload)
      });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(firstBody);
    });
  });

  describe('6. Transactions: Self-Subscribe, Direct Recharge, Referral Reward', () => {
    it('updates garage referredByGarageId and persists in database', async () => {
      // Firebase erasure PR 2 batch 4 (2026-12-09): the route is D1-only.
      const db = createTestD1();
      const now = Date.now();
      await insertGarage(db, {
        id: 'garage-target', name: 'Target Garage', status: 'active',
        createdByDelegateId: null, referrerId: null, createdAt: now, updatedAt: now
      });
      d1State.db = db;

      const res = await call('/api/garages/update', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({
          id: 'garage-target',
          referredByGarageId: 'garage-referrer',
          referredByGarageName: 'Referrer Garage'
        })
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);

      const target = await db
        .prepare('SELECT referredByGarageId, referredByGarageName FROM garages WHERE id = ?')
        .bind('garage-target').first() as any;
      expect(target.referredByGarageId).toBe('garage-referrer');
      expect(target.referredByGarageName).toBe('Referrer Garage');
    });

    it('recalculates cars inside count accurately', async () => {
      // Firebase erasure PR 2 batch 7 (2026-12-08): the route is D1-only.
      const db = createTestD1();
      const now = Date.now();
      await insertGarage(db, {
        id: 'garage-a', name: 'Garage Alpha', status: 'active',
        createdByDelegateId: null, referrerId: null, createdAt: now, updatedAt: now
      });
      await db.prepare('UPDATE garages SET carsInside = 99 WHERE id = ?').bind('garage-a').run();
      await upsertVehicle(db, 'garage-a', 'v1', { plateNumber: 'abc', status: 'inside', entryTime: now });
      await upsertVehicle(db, 'garage-a', 'v2', { plateNumber: 'abd', status: 'inside', entryTime: now });
      await upsertVehicle(db, 'garage-a', 'v3', { plateNumber: 'abe', status: 'outside', entryTime: now, exitTime: now });
      d1State.db = db;

      const res = await call('/api/garages/recalculate-cars-inside', tokens.admin, {
        method: 'POST',
        body: JSON.stringify({ garageId: 'garage-a' })
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ success: true, count: 2 });
      const garage = await db.prepare('SELECT carsInside FROM garages WHERE id = ?').bind('garage-a').first() as any;
      expect(Number(garage.carsInside)).toBe(2);
      const summary = await db.prepare('SELECT carsInside FROM maintained_summary WHERE garageId = ? AND docId = ?')
        .bind('garage-a', 'current').first() as any;
      expect(Number(summary.carsInside)).toBe(2);
    });

    it('rejects client-written activity logs with 403', async () => {
      d1State.db = createTestD1();
      const res = await call('/api/activity-logs/add', tokens.garage, {
        method: 'POST',
        body: JSON.stringify({ action: 'test' })
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ success: false, error: 'SERVER_GENERATED_ONLY' });
    });
  });
});
