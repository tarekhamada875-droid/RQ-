/**
 * Repo-layer contract tests (Phase 2 PR 5 of the Firebase-to-Cloudflare
 * migration). These encode the D1 transaction discipline that replaces
 * Firestore runTransaction:
 *   * guarded credit mutation (check in the WHERE clause, not in memory)
 *   * idempotency-key UNIQUE claim as the concurrency guard
 *   * batch atomicity — a failed guard rolls back the whole write set
 *   * SQL arithmetic for counters (no last-write-wins)
 * The money semantics themselves are judged by the existing route tests
 * during the Phase 3 ports; these tests lock the repo mechanics.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createTestD1 } from '../testD1';
import type { TestD1 } from '../testD1';
import * as garages from './garages';
import * as vehicles from './vehicles';
import * as subscribers from './subscribers';
import * as dailyStats from './dailyStats';
import * as idempotency from './idempotency';
import * as sessions from './sessions';
import * as creditLedger from './creditLedger';
import * as activityLogs from './activityLogs';
import { touchWorkerSessionD1, revokeWorkerSessionD1, sessionIndexId } from '../writePort/sessionWrites';

let db: TestD1;

beforeEach(() => {
  db = createTestD1();
});

const NOW = 1_700_000_000_000;

async function seedGarage(overrides: Record<string, unknown> = {}) {
  await garages.insertGarage(db, {
    id: 'g1',
    name: 'Garage One',
    nameKey: 'garageone',
    phone: '01000000000',
    billingModel: 'prepaid_credits',
    credits: 5,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  });
}

describe('garages repo', () => {
  it('round-trips a garage with boolean/JSON decoding', async () => {
    await seedGarage({ isTrial: true, activeSessionIds: ['s1', 's2'] });
    const garage = await garages.getGarage(db, 'g1');
    expect(garage).not.toBeNull();
    expect(garage!.credits).toBe(5);
    expect(garage!.isTrial).toBe(true);
    expect(garage!.hasMonthlySubscribers).toBe(false);
    expect(garage!.activeSessionIds).toEqual(['s1', 's2']);
    expect(garage!.createdAt).toBe(NOW);
  });

  it('finds garages by nameKey and phone via the indexed lookups', async () => {
    await seedGarage();
    await garages.insertGarage(db, { id: 'g2', name: 'Two', nameKey: 'two', phone: '01111111111' });
    expect((await garages.findGarageByNameKey(db, 'two'))!.id).toBe('g2');
    expect((await garages.findGarageByPhone(db, '01000000000'))!.id).toBe('g1');
    expect(await garages.findGarageByNameKey(db, 'missing')).toBeNull();
  });

  it('updateGarageFields touches only the listed columns and stamps updatedAt', async () => {
    await seedGarage();
    await garages.updateGarageFields(db, 'g1', { isLocked: true, lockReason: 'manual' });
    const garage = await garages.getGarage(db, 'g1');
    expect(garage!.isLocked).toBe(true);
    expect(garage!.lockReason).toBe('manual');
    expect(garage!.name).toBe('Garage One');
    expect(garage!.updatedAt).toBeGreaterThan(NOW);
  });

  it('debitCreditsGuarded moves credits only when the balance allows', async () => {
    await seedGarage({ credits: 3 });
    const ok = await garages.debitCreditsGuarded(db, 'g1', 2);
    expect(ok).toEqual({ ok: true, balanceAfter: 1 });
    const broke = await garages.debitCreditsGuarded(db, 'g1', 2);
    expect(broke).toEqual({ ok: false, error: 'INSUFFICIENT_CREDITS' });
    expect((await garages.getGarage(db, 'g1'))!.credits).toBe(1);
  });

  it('debitCreditsGuarded distinguishes a missing garage from an empty balance', async () => {
    const missing = await garages.debitCreditsGuarded(db, 'nope', 1);
    expect(missing).toEqual({ ok: false, error: 'GARAGE_NOT_FOUND' });
  });

  it('grantCreditsGuarded enforces the credit wall in the WHERE clause', async () => {
    await seedGarage({ credits: 8 });
    const over = await garages.grantCreditsGuarded(db, 'g1', 5, 10);
    expect(over).toEqual({ ok: false, error: 'CREDIT_LIMIT_EXCEEDED' });
    expect((await garages.getGarage(db, 'g1'))!.credits).toBe(8);
    const ok = await garages.grantCreditsGuarded(db, 'g1', 2, 10);
    expect(ok).toEqual({ ok: true, balanceAfter: 10 });
  });

  it('applyCheckInCounters resets on a new day and accumulates otherwise', async () => {
    await seedGarage();
    await garages.updateGarageFields(db, 'g1', { carsInside: 2, todayCount: 7, todayRevenue: 50.5, lastTransactionDate: 'yesterday' });
    await garages.applyCheckInCounters(db, 'g1', { today: '2026-12-07', isNewDay: true, carsInsideDelta: 1 });
    let garage = await garages.getGarage(db, 'g1');
    expect(garage!.carsInside).toBe(3);
    expect(garage!.todayCount).toBe(1);
    expect(garage!.todayRevenue).toBe(0);
    expect(garage!.lastTransactionDate).toBe('2026-12-07');

    await garages.applyCheckInCounters(db, 'g1', { today: '2026-12-07', isNewDay: false, carsInsideDelta: 1, revenueDelta: 25.25 });
    garage = await garages.getGarage(db, 'g1');
    expect(garage!.carsInside).toBe(4);
    expect(garage!.todayCount).toBe(2);
    expect(garage!.todayRevenue).toBeCloseTo(25.25, 6);
  });
});

describe('vehicles repo', () => {
  it('upserts with merge semantics: omitted columns keep their values', async () => {
    await seedGarage();
    await vehicles.upsertVehicle(db, 'g1', 'ABC123', {
      plateNumber: 'ABC 123',
      plateNumberRaw: 'ABC123',
      type: 'car',
      status: 'inside',
      entryTime: NOW,
      isSubscriber: false
    });
    await vehicles.upsertVehicle(db, 'g1', 'ABC123', { status: 'outside', exitTime: NOW + 1000 });
    const vehicle = await vehicles.getVehicle(db, 'g1', 'ABC123');
    expect(vehicle!.status).toBe('outside');
    expect(vehicle!.type).toBe('car');
    expect(vehicle!.entryTime).toBe(NOW);
    expect(vehicle!.exitTime).toBe(NOW + 1000);
    expect(vehicle!.plateNumberRaw).toBe('ABC123');
  });

  it('finds vehicles by plate and by status', async () => {
    await seedGarage();
    await vehicles.upsertVehicle(db, 'g1', 'A1', { plateNumberRaw: 'A1', status: 'inside', entryTime: NOW });
    await vehicles.upsertVehicle(db, 'g1', 'B2', { plateNumberRaw: 'B2', status: 'outside', entryTime: NOW + 1 });
    expect((await vehicles.findVehicleByPlateRaw(db, 'g1', 'B2'))!.id).toBe('B2');
    const inside = await vehicles.queryVehiclesByStatus(db, 'g1', 'inside');
    expect(inside.map((v) => v.id)).toEqual(['A1']);
  });

  it('transitionVehicleStatus only moves vehicles in the expected state', async () => {
    await seedGarage();
    await vehicles.upsertVehicle(db, 'g1', 'A1', { status: 'outside' });
    const moved = await vehicles.transitionVehicleStatus(db, 'g1', 'A1', 'outside', 'inside', { entryTime: NOW });
    expect(moved).toBe(true);
    const blocked = await vehicles.transitionVehicleStatus(db, 'g1', 'A1', 'outside', 'inside');
    expect(blocked).toBe(false);
    expect((await vehicles.getVehicle(db, 'g1', 'A1'))!.status).toBe('inside');
  });

  it('deletes vehicles', async () => {
    await seedGarage();
    await vehicles.upsertVehicle(db, 'g1', 'A1', { status: 'inside' });
    expect(await vehicles.deleteVehicle(db, 'g1', 'A1')).toBe(1);
    expect(await vehicles.getVehicle(db, 'g1', 'A1')).toBeNull();
  });
});

describe('subscribers repo', () => {
  it('looks a subscriber up by plateRaw first, then by normalized number', async () => {
    await seedGarage();
    await subscribers.insertSubscriber(db, {
      garageId: 'g1',
      id: 'sub1',
      plateNumber: 'ABC 123',
      plateNumberRaw: 'ABC123',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      status: 'active'
    });
    const byRaw = await subscribers.lookupSubscriberByPlate(db, 'g1', { plateRaw: 'ABC123', plateNumber: 'ABC 123' });
    expect(byRaw!.id).toBe('sub1');
    const byNumber = await subscribers.lookupSubscriberByPlate(db, 'g1', { plateRaw: 'OTHER', plateNumber: 'ABC 123' });
    expect(byNumber!.id).toBe('sub1');
    expect(await subscribers.lookupSubscriberByPlate(db, 'g1', { plateRaw: 'X', plateNumber: 'Y' })).toBeNull();
  });

  it('updateSubscriberFields merges fields', async () => {
    await seedGarage();
    await subscribers.insertSubscriber(db, { garageId: 'g1', id: 'sub1', status: 'active', startDate: '2026-12-01' });
    await subscribers.updateSubscriberFields(db, 'g1', 'sub1', { endDate: '2027-01-31', status: 'expired' });
    const sub = await subscribers.getSubscriber(db, 'g1', 'sub1');
    expect(sub!.endDate).toBe('2027-01-31');
    expect(sub!.status).toBe('expired');
    expect(sub!.startDate).toBe('2026-12-01');
  });
});

describe('dailyStats repo', () => {
  it('bumpDailyStats creates the row on first touch and accumulates after', async () => {
    await dailyStats.bumpDailyStats(db, 'g1', '2026-12-07', { countDelta: 1, revenueDelta: 20, limitValue: 100 });
    await dailyStats.bumpDailyStats(db, 'g1', '2026-12-07', { countDelta: 1, revenueDelta: 22.5 });
    const stats = await dailyStats.getDailyStats(db, 'g1', '2026-12-07');
    expect(stats!.count).toBe(2);
    expect(stats!.revenue).toBeCloseTo(42.5, 6);
    expect(stats!.limitValue).toBe(100);
  });

  it('writeDailyReport merges the report without losing counters', async () => {
    await dailyStats.bumpDailyStats(db, 'g1', '2026-12-07', { countDelta: 3, revenueDelta: 10 });
    await dailyStats.writeDailyReport(db, 'g1', '2026-12-07', { byType: { car: 3 } }, 2);
    const stats = await dailyStats.getDailyStats(db, 'g1', '2026-12-07');
    expect(stats!.count).toBe(3);
    expect(stats!.report).toEqual({ byType: { car: 3 } });
    expect(stats!.reportAggregateVersion).toBe(2);
  });

  it('lists a date range in day order', async () => {
    await dailyStats.bumpDailyStats(db, 'g1', '2026-12-08', { countDelta: 1, revenueDelta: 0 });
    await dailyStats.bumpDailyStats(db, 'g1', '2026-12-06', { countDelta: 1, revenueDelta: 0 });
    const range = await dailyStats.listDailyStatsRange(db, 'g1', '2026-12-01', '2026-12-31');
    expect(range.map((s) => s.dateId)).toEqual(['2026-12-06', '2026-12-08']);
  });
});

describe('idempotency repo — the concurrency guard', () => {
  const endpoint = '/api/vehicles/check-in';

  it('claims a fresh key and returns the duplicate with the cached result afterwards', async () => {
    const id = idempotency.idempotencyRecordId('key-1', endpoint, 'user-1');
    const first = await idempotency.claimIdempotencyRecord(db, {
      idempotencyKey: 'key-1', endpoint, actorUid: 'user-1', requestFingerprint: 'fp-1'
    }, NOW);
    expect(first.status).toBe('claimed');

    await idempotency.saveIdempotencyResult(db, id, { ok: true, vehicleId: 'A1' });

    const second = await idempotency.claimIdempotencyRecord(db, {
      idempotencyKey: 'key-1', endpoint, actorUid: 'user-1', requestFingerprint: 'fp-1'
    }, NOW + 1000);
    expect(second).toEqual({ status: 'duplicate', cachedResult: { ok: true, vehicleId: 'A1' } });
  });

  it('rejects key reuse with a different fingerprint (IDEMPOTENCY_KEY_REUSE)', async () => {
    await idempotency.claimIdempotencyRecord(db, {
      idempotencyKey: 'key-1', endpoint, actorUid: 'user-1', requestFingerprint: 'fp-1'
    }, NOW);
    const reuse = await idempotency.claimIdempotencyRecord(db, {
      idempotencyKey: 'key-1', endpoint, actorUid: 'user-1', requestFingerprint: 'fp-DIFFERENT'
    }, NOW + 1000);
    expect(reuse.status).toBe('reuse-error');
  });

  it('lets a different actor or endpoint reuse the same raw key (scoped keys)', async () => {
    await idempotency.claimIdempotencyRecord(db, { idempotencyKey: 'k', endpoint, actorUid: 'u1' }, NOW);
    const other = await idempotency.claimIdempotencyRecord(db, { idempotencyKey: 'k', endpoint, actorUid: 'u2' }, NOW);
    expect(other.status).toBe('claimed');
  });

  it('reclaims an expired key instead of returning a stale duplicate', async () => {
    await idempotency.claimIdempotencyRecord(db, {
      idempotencyKey: 'key-1', endpoint, actorUid: 'user-1', requestFingerprint: 'fp-1'
    }, NOW);
    const afterTtl = await idempotency.claimIdempotencyRecord(db, {
      idempotencyKey: 'key-1', endpoint, actorUid: 'user-1', requestFingerprint: 'fp-1'
    }, NOW + 25 * 60 * 60 * 1000);
    expect(afterTtl.status).toBe('claimed');
  });

  it('deleteExpiredIdempotencyRecords only removes expired rows', async () => {
    await idempotency.claimIdempotencyRecord(db, { idempotencyKey: 'old', endpoint }, NOW);
    await idempotency.claimIdempotencyRecord(db, { idempotencyKey: 'new', endpoint }, NOW + 1000);
    const deleted = await idempotency.deleteExpiredIdempotencyRecords(db, NOW + 24 * 60 * 60 * 1000);
    expect(deleted).toBe(1);
    const row = await idempotency.getIdempotencyRecord(db, idempotency.idempotencyRecordId('new', endpoint, undefined));
    expect(row).not.toBeNull();
  });
});

describe('sessions repo', () => {
  const session = {
    role: 'garage',
    uid: 'u1',
    sessionId: 'dev-1',
    entityId: 'g1',
    garageId: 'g1',
    displayName: 'Garage One',
    isActive: true,
    lastActive: NOW,
    sessionTokenExpiresAt: NOW + 86_400_000
  };

  it('upserts, reads, and touches sessions', async () => {
    await sessions.upsertSession(db, session);
    const record = await sessions.getSession(db, 'garage', 'u1', 'dev-1');
    expect(record!.isActive).toBe(true);
    expect(record!.entityId).toBe('g1');
    expect(record!.lastActive).toBe(NOW);

    const touched = await sessions.touchSession(db, 'garage', 'u1', 'dev-1', NOW + 5000);
    expect(touched).toBe(true);
    expect((await sessions.getSession(db, 'garage', 'u1', 'dev-1'))!.lastActive).toBe(NOW + 5000);
  });

  it('touchSession cannot resurrect a revoked session', async () => {
    await sessions.upsertSession(db, session);
    await sessions.revokeSession(db, 'garage', 'u1', 'dev-1');
    const touched = await sessions.touchSession(db, 'garage', 'u1', 'dev-1', NOW + 5000);
    expect(touched).toBe(false);
    expect((await sessions.getSession(db, 'garage', 'u1', 'dev-1'))!.isActive).toBe(false);
  });

  it('deactivateExpiredSessions flips only idle-past-window sessions', async () => {
    await sessions.upsertSession(db, session);
    await sessions.upsertSession(db, { ...session, uid: 'u2', sessionId: 'dev-2', lastActive: NOW - 25 * 60 * 60 * 1000 });
    const flipped = await sessions.deactivateExpiredSessions(db, 24 * 60 * 60 * 1000, NOW);
    expect(flipped).toBe(1);
    expect((await sessions.getSession(db, 'garage', 'u1', 'dev-1'))!.isActive).toBe(true);
    expect((await sessions.getSession(db, 'garage', 'u2', 'dev-2'))!.isActive).toBe(false);
  });

  it('round-trips the session_index resolution records', async () => {
    await sessions.upsertSessionIndex(db, {
      id: 'idx-1',
      uid: 'u1',
      sessionHash: 'hash-1',
      role: 'garage',
      entityCollection: 'garages',
      entityId: 'g1',
      lastActive: NOW
    });
    const index = await sessions.getSessionIndex(db, 'idx-1');
    expect(index!.sessionHash).toBe('hash-1');
    expect(index!.isActive).toBe(true);
    await sessions.upsertSessionIndex(db, { id: 'idx-1', isActive: false, lastActive: NOW + 1 });
    expect((await sessions.getSessionIndex(db, 'idx-1'))!.isActive).toBe(false);
  });
});

describe('writePort touchWorkerSessionD1 (heartbeat resurrect guard)', () => {
  const session = {
    role: 'garage',
    uid: 'u1',
    sessionId: 'dev-1',
    entityId: 'g1',
    garageId: 'g1',
    displayName: 'Garage One',
    isActive: true,
    lastActive: NOW,
    sessionTokenExpiresAt: NOW + 86_400_000
  };

  it('does not resurrect a revoked session (sessions row stays isActive=0, session_index stays inactive)', async () => {
    await sessions.upsertSession(db, session);
    const indexId = sessionIndexId('u1', 'dev-1');
    await sessions.upsertSessionIndex(db, {
      id: indexId, uid: 'u1', sessionHash: indexId, role: 'garage',
      entityCollection: 'garages', entityId: 'g1', lastActive: NOW
    });

    // Revoke the session — this flips both the device row and the index to inactive.
    await revokeWorkerSessionD1(db, 'garage', 'u1', 'dev-1');
    expect((await sessions.getSession(db, 'garage', 'u1', 'dev-1'))!.isActive).toBe(false);
    expect((await sessions.getSessionIndex(db, indexId))!.isActive).toBe(false);

    // A heartbeat that races the revoke must be a full no-op.
    await touchWorkerSessionD1(db, 'garage', 'u1', 'dev-1', NOW + 5000);

    // The device row must stay revoked.
    const deviceRow = await sessions.getSession(db, 'garage', 'u1', 'dev-1');
    expect(deviceRow!.isActive).toBe(false);
    // The lastActive must NOT have been bumped by the touch.
    expect(deviceRow!.lastActive).toBe(NOW);

    // The session_index must also stay inactive.
    const indexRow = await sessions.getSessionIndex(db, indexId);
    expect(indexRow!.isActive).toBe(false);
  });

  it('still bumps lastActive and reactivates the index for an active session (happy path)', async () => {
    await sessions.upsertSession(db, session);
    const indexId = sessionIndexId('u1', 'dev-1');
    await sessions.upsertSessionIndex(db, {
      id: indexId, uid: 'u1', sessionHash: indexId, role: 'garage',
      entityCollection: 'garages', entityId: 'g1', lastActive: NOW
    });

    await touchWorkerSessionD1(db, 'garage', 'u1', 'dev-1', NOW + 5000);

    const deviceRow = await sessions.getSession(db, 'garage', 'u1', 'dev-1');
    expect(deviceRow!.isActive).toBe(true);
    expect(deviceRow!.lastActive).toBe(NOW + 5000);

    const indexRow = await sessions.getSessionIndex(db, indexId);
    expect(indexRow!.isActive).toBe(true);
    expect(indexRow!.lastActive).toBe(NOW + 5000);
  });
});

describe('creditLedger repo', () => {
  it('inserts and reads ledger entries with the audit fields intact', async () => {
    await seedGarage();
    await creditLedger.insertLedgerEntry(db, {
      id: 'entry-1',
      garageId: 'g1',
      garageName: 'Garage One',
      kind: 'debit',
      amount: 1,
      balanceBefore: 5,
      balanceAfter: 4,
      actorUid: 'u1',
      actorRole: 'garage',
      reason: 'regular_vehicle_entry',
      occurredAt: new Date(NOW).toISOString(),
      idempotencyKey: 'fp-1',
      source: 'check-in',
      paymentConfirmed: false,
      paymentAmountEgp: null,
      referredGarageId: null,
      extra: null,
      createdAt: NOW
    });
    const entry = await creditLedger.getLedgerEntry(db, 'entry-1');
    expect(entry!.amount).toBe(1);
    expect(entry!.balanceAfter).toBe(4);
    expect(entry!.paymentConfirmed).toBe(false);
    expect(await creditLedger.countLedgerEntriesByKey(db, 'fp-1')).toBe(1);
    expect((await creditLedger.listLedgerByGarage(db, 'g1')).map((e) => e.id)).toEqual(['entry-1']);
  });
});

describe('activityLogs repo', () => {
  it('inserts, lists newest-first, and expires by the TTL index', async () => {
    await seedGarage();
    await activityLogs.insertActivityLog(db, { id: 'log-1', garageId: 'g1', actionType: 'check_in', timestamp: NOW, expireAt: NOW + 1000, payload: { plate: 'A1' } });
    await activityLogs.insertActivityLog(db, { id: 'log-2', garageId: 'g1', actionType: 'check_out', timestamp: NOW + 1, expireAt: NOW + 1000 });
    expect(await activityLogs.countActivityLogs(db, 'g1')).toBe(2);
    const logs = await activityLogs.listActivityByGarage(db, 'g1');
    expect(logs.map((l) => l.id)).toEqual(['log-2', 'log-1']);
    expect(logs[1].payload).toEqual({ plate: 'A1' });

    const deleted = await activityLogs.deleteExpiredActivityLogs(db, NOW + 2000);
    expect(deleted).toBe(2);
    expect(await activityLogs.countActivityLogs(db, 'g1')).toBe(0);
  });
});

describe('the check-in write batch — full transaction discipline', () => {
  const endpoint = '/api/vehicles/check-in';

  it('commits the whole guarded write set when every guard passes', async () => {
    await seedGarage({ credits: 3 });
    await garages.updateGarageFields(db, 'g1', { carsInside: 0 });
    const claimId = idempotency.idempotencyRecordId('key-1', endpoint, 'u1');
    const claim = idempotency.claimStatement(claimId, endpoint, 'u1', 'fp-1', NOW);
    const results = await db.batch([
      db.prepare(claim.sql).bind(...claim.params),
      db.prepare('UPDATE garages SET credits = credits - 1, updatedAt = ? WHERE id = ?').bind(NOW, 'g1'),
      db.prepare(
        `INSERT INTO vehicles (garageId, id, plateNumberRaw, status, entryTime, isSubscriber)
         VALUES ('g1', 'A1', 'A1', 'inside', ?, 0)
         ON CONFLICT (garageId, id) DO UPDATE SET status = excluded.status, entryTime = excluded.entryTime`
      ).bind(NOW),
      db.prepare(
        `UPDATE garages SET carsInside = MAX(0, carsInside + 1), todayCount = todayCount + 1, lastTransactionDate = '2026-12-07' WHERE id = 'g1'`
      ).bind()
    ]);
    expect(results.every((r) => r.success)).toBe(true);

    const garage = await garages.getGarage(db, 'g1');
    expect(garage!.credits).toBe(2);
    expect(garage!.carsInside).toBe(1);
    const vehicle = await vehicles.getVehicle(db, 'g1', 'A1');
    expect(vehicle!.status).toBe('inside');
    const dup = await idempotency.claimIdempotencyRecord(db, { idempotencyKey: 'key-1', endpoint, actorUid: 'u1', requestFingerprint: 'fp-1' }, NOW + 1);
    expect(dup.status).toBe('duplicate');
  });

  it('rolls back the ENTIRE batch when the credit guard fails — no partial money writes', async () => {
    await seedGarage({ credits: 0 });
    await garages.updateGarageFields(db, 'g1', { carsInside: 0 });
    const claimId = idempotency.idempotencyRecordId('key-2', endpoint, 'u1');
    const claim = idempotency.claimStatement(claimId, endpoint, 'u1', 'fp-2', NOW);

    await expect(db.batch([
      db.prepare(claim.sql).bind(...claim.params),
      db.prepare('UPDATE garages SET credits = credits - 1, updatedAt = ? WHERE id = ?').bind(NOW, 'g1'),
      db.prepare(
        `INSERT INTO vehicles (garageId, id, plateNumberRaw, status, entryTime, isSubscriber)
         VALUES ('g1', 'A1', 'A1', 'inside', ?, 0)
         ON CONFLICT (garageId, id) DO UPDATE SET status = excluded.status, entryTime = excluded.entryTime`
      ).bind(NOW)
    ])).rejects.toThrow('D1_GUARD_INSUFFICIENT_CREDITS');

    const garage = await garages.getGarage(db, 'g1');
    expect(garage!.credits).toBe(0);
    expect(garage!.carsInside).toBe(0);
    expect(await vehicles.getVehicle(db, 'g1', 'A1')).toBeNull();
    expect(await idempotency.getIdempotencyRecord(db, claimId)).toBeNull();
  });

  it('the trigger alone cannot be bypassed by a direct statement either', async () => {
    await seedGarage({ credits: 1 });
    await expect(
      db.prepare('UPDATE garages SET credits = credits - 5 WHERE id = ?').bind('g1').run()
    ).rejects.toThrow('D1_GUARD_INSUFFICIENT_CREDITS');
    expect((await garages.getGarage(db, 'g1'))!.credits).toBe(1);
  });
});
