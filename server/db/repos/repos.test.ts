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
import * as subscribers from './subscribers';
import * as dailyStats from './dailyStats';
import * as idempotency from './idempotency';
import * as sessions from './sessions';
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
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  });
}

describe('garages repo', () => {
  it('round-trips a garage with boolean/JSON decoding', async () => {
    await seedGarage({ isTrial: true });
    const garage = await garages.getGarage(db, 'g1');
    expect(garage).not.toBeNull();
    expect(garage!.packageEndsAt).toBeNull();
    expect(garage!.isTrial).toBe(true);
    expect(garage!.hasMonthlySubscribers).toBe(false);
    expect(garage!.createdAt).toBe(NOW);
  });

  it('finds garages by nameKey and phone via the indexed lookups', async () => {
    await seedGarage();
    await garages.insertGarage(db, { id: 'g2', name: 'Two', nameKey: 'two', phone: '01111111111' });
    expect((await garages.findGarageByNameKey(db, 'two'))!.id).toBe('g2');
    expect((await garages.findGarageByPhone(db, '01000000000'))!.id).toBe('g1');
    expect(await garages.findGarageByNameKey(db, 'missing')).toBeNull();
  });

  it('pages bounded legacy name-key matches', async () => {
    for (let index = 0; index < 101; index += 1) {
      await garages.insertGarage(db, {
        id: `g-${String(index).padStart(3, '0')}`,
        name: `Legacy ${index}`,
        nameKey: null
      });
    }
    const queries: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      queries.push(sql);
      return originalPrepare(sql);
    };

    const matches = await garages.findLegacyGarageNameKeyMatches(db, (key) => key === 'legacy 100');

    expect(matches.map((row) => row.id)).toEqual(['g-100']);
    const legacyQueries = queries.filter((sql) => sql.includes('nameKey IS NULL'));
    expect(legacyQueries.length).toBeGreaterThan(1);
    expect(legacyQueries.every((sql) => sql.includes('ORDER BY id ASC') && sql.includes('LIMIT ?'))).toBe(true);
  });

  it('fails closed when the legacy name-key scan cap is exceeded', async () => {
    for (let index = 0; index < 3; index += 1) {
      await garages.insertGarage(db, {
        id: `g-${index}`,
        name: `Legacy ${index}`,
        nameKey: null
      });
    }

    await expect(garages.findLegacyGarageNameKeyMatches(db, () => false, 2))
      .rejects.toMatchObject({ message: 'LEGACY_NAME_KEY_BACKFILL_PENDING', statusCode: 503 });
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

  it('uses the event cursor index without a temporary sort', async () => {
    const result = await db.prepare(
      `EXPLAIN QUERY PLAN
       SELECT e.rowid AS eventRowId, e.eventId, e.eventType, e.aggregateId, s.*
       FROM events e
       LEFT JOIN subscribers s ON s.garageId = e.garageId AND s.id = e.aggregateId
       WHERE e.garageId = ? AND e.aggregateType = 'subscriber' AND e.rowid > ?
       ORDER BY e.rowid ASC
       LIMIT ?`
    ).bind('g1', 0, 51).all();
    const details = (result.results || []).map((row) => String(row.detail)).join('\n');
    expect(details).toContain('idx_events_garageAggregate');
    expect(details).not.toContain('USE TEMP B-TREE FOR ORDER BY');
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
  const endpoint = '/api/subscribers/add';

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

  it('fails closed when a claim has no usable saved result', async () => {
    const args = {
      idempotencyKey: 'incomplete-key',
      endpoint,
      actorUid: 'user-1',
      requestFingerprint: 'fp-1'
    };
    const first = await idempotency.claimIdempotencyRecord(db, args, NOW);
    expect(first.status).toBe('claimed');

    const incomplete = await idempotency.claimIdempotencyRecord(db, args, NOW + 1000);
    expect(incomplete).toEqual({ status: 'reuse-error' });

    const id = idempotency.idempotencyRecordId(args.idempotencyKey, endpoint, args.actorUid);
    await db.prepare('UPDATE idempotency_records SET resultJson = ? WHERE id = ?').bind('not-json', id).run();
    const malformed = await idempotency.claimIdempotencyRecord(db, args, NOW + 2000);
    expect(malformed).toEqual({ status: 'reuse-error' });

    await db.prepare('UPDATE idempotency_records SET expiresAt = NULL WHERE id = ?').bind(id).run();
    const missingExpiry = await idempotency.claimIdempotencyRecord(db, args, NOW + 3000);
    expect(missingExpiry).toEqual({ status: 'reuse-error' });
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
  const endpoint = '/api/subscribers/add';

  it('commits the whole guarded write set when every guard passes', async () => {
    await seedGarage();
    await garages.updateGarageFields(db, 'g1', { carsInside: 0 });
    const claimId = idempotency.idempotencyRecordId('key-1', endpoint, 'u1');
    const claim = idempotency.claimStatement(claimId, endpoint, 'u1', 'fp-1', NOW);
    const results = await db.batch([
      db.prepare(claim.sql).bind(...claim.params),
      db.prepare(
        `INSERT INTO maintained_summary (garageId, docId, carsInside, updatedAt)
         VALUES ('g1', 'current', 1, ?)
         ON CONFLICT (garageId, docId) DO UPDATE SET carsInside = excluded.carsInside, updatedAt = excluded.updatedAt`
      ).bind(NOW),
      db.prepare(
        `UPDATE garages SET carsInside = MAX(0, carsInside + 1), todayCount = todayCount + 1, lastTransactionDate = '2026-12-07' WHERE id = 'g1'`
      ).bind(),
      idempotency.saveIdempotencyResultStmt(db, claimId, { success: true })
    ]);
    expect(results.every((r) => r.success)).toBe(true);

    const garage = await garages.getGarage(db, 'g1');
    expect(garage!.carsInside).toBe(1);
    const summaryRow = await db.prepare('SELECT carsInside FROM maintained_summary WHERE garageId = ? AND docId = ?').bind('g1', 'current').first() as any;
    expect(Number(summaryRow.carsInside)).toBe(1);
    const dup = await idempotency.claimIdempotencyRecord(db, { idempotencyKey: 'key-1', endpoint, actorUid: 'u1', requestFingerprint: 'fp-1' }, NOW + 1);
    expect(dup.status).toBe('duplicate');
  });

  it('rolls back the ENTIRE batch when one statement fails — no partial writes', async () => {
    await seedGarage();
    await garages.updateGarageFields(db, 'g1', { carsInside: 0 });
    const claimId = idempotency.idempotencyRecordId('key-2', endpoint, 'u1');
    const claim = idempotency.claimStatement(claimId, endpoint, 'u1', 'fp-2', NOW);

    await expect(db.batch([
      db.prepare(claim.sql).bind(...claim.params),
      db.prepare("INSERT INTO garages (id, name) VALUES ('g1', 'duplicate-id')"),
      db.prepare(
        `INSERT INTO maintained_summary (garageId, docId, carsInside, updatedAt)
         VALUES ('g1', 'current', 1, ?)
         ON CONFLICT (garageId, docId) DO UPDATE SET carsInside = excluded.carsInside, updatedAt = excluded.updatedAt`
      ).bind(NOW)
    ])).rejects.toThrow('UNIQUE constraint failed');

    const garage = await garages.getGarage(db, 'g1');
    expect(garage!.carsInside).toBe(0);
    expect(await db.prepare('SELECT carsInside FROM maintained_summary WHERE garageId = ? AND docId = ?').bind('g1', 'current').first()).toBeNull();
    expect(await idempotency.getIdempotencyRecord(db, claimId)).toBeNull();
  });

});
