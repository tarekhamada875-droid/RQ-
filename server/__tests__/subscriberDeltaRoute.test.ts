import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertSubscriber } from '../db/repos/subscribers';
import { insertDomainEventD1 } from '../db/repos/events';

// GET /api/garages/:id/subscribers/delta — the notebook's watermark feed:
// rows changed after `since`, deleted ids from the event ledger, the active
// count for reconciliation, and the server clock to store as the next
// watermark. Garage scope is enforced; since=0 is the full first sync.

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
}));

import { registerGarageSubscriberReads } from '../garageRoutes/subscriberReads';
import { subscribersDeltaDoor } from '../db/readPort/garageSubscriberReads';

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'active', createdAt: 1, updatedAt: 1 });
  await insertGarage(db, { id: 'g2', name: 'Garage Two', status: 'active', createdAt: 1, updatedAt: 1 });
});

function createHarness(role: string, principalGarageId?: string) {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      if (method === 'get') routes.set(path, handlers[handlers.length - 1] as any);
      return app;
    },
  });
  registerGarageSubscriberReads(app as any);
  return {
    async get(path: string, query: Record<string, string> = {}) {
      const handler = routes.get(path);
      if (!handler) throw new Error(`no route: ${path}`);
      return handler({
        env: { DB: db },
        get: (key: string) => (key === 'user' ? { role, uid: 'u1', garageId: principalGarageId } : undefined),
        req: {
          query: (key: string) => query[key],
          param: (key: string) => (key === 'id' ? (query.__id ?? 'g1') : undefined),
        },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

describe('GET /api/garages/:id/subscribers/delta', () => {
  const payloadOf = (res: { data: { data?: any } }) => res.data.data ?? res.data;

  it('returns the full list as changed rows on since=0, with the active count', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', createdAt: 1_000, updatedAt: 1_000 });
    await insertSubscriber(db, { garageId: 'g1', id: 's2', plateNumber: 'xyz 789', plateNumberRaw: 'xyz789', createdAt: 2_000 });

    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/garages/:id/subscribers/delta', { since: '0' });

    expect(res.status).toBe(200);
    expect(payloadOf(res).changed).toHaveLength(2);
    expect(payloadOf(res).changed.map((s: any) => s.id).sort()).toEqual(['s1', 's2']);
    expect(payloadOf(res).activeCount).toBe(2);
    expect(payloadOf(res).deletedIds).toEqual([]);
    expect(payloadOf(res).hasMore).toBe(false);
    expect(payloadOf(res).serverTime).toBeGreaterThan(0);
  });

  it('returns only rows changed after the event cursor, including legacy rows without updatedAt', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 'old', plateNumberRaw: 'old1', createdAt: 1_000 });
    await insertSubscriber(db, { garageId: 'g1', id: 'new', plateNumberRaw: 'new1', createdAt: 1_000, updatedAt: 9_000 });

    const harness = createHarness('garage', 'g1');
    const full = await harness.get('/api/garages/:id/subscribers/delta', { since: '0' });
    const fullPayload = payloadOf(full);
    expect(fullPayload.changed.map((s: any) => s.id).sort()).toEqual(['new', 'old']);

    await insertDomainEventD1(db, {
      garageId: 'g1', aggregateType: 'subscriber', aggregateId: 'new', eventType: 'subscriber_updated',
      actorUid: 'admin', actorRole: 'admin', payload: {}
    });
    const res = await harness.get('/api/garages/:id/subscribers/delta', {
      since: '5000', syncCursor: String(fullPayload.syncCursor)
    });

    expect(payloadOf(res).changed.map((s: any) => s.id)).toEqual(['new']);
    expect(payloadOf(res).activeCount).toBe(2);
  });

  it('returns subscriber_deleted ids from the event ledger after the event cursor', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 'kept', plateNumberRaw: 'kept1', createdAt: 1_000, updatedAt: 1_000 });
    const harness = createHarness('garage', 'g1');
    const initial = await harness.get('/api/garages/:id/subscribers/delta', { since: '0' });
    const initialPayload = payloadOf(initial);
    const watermark = Date.now() - 60_000;
    await insertDomainEventD1(db, {
      garageId: 'g1',
      aggregateType: 'subscriber',
      aggregateId: 'gone',
      eventType: 'subscriber_deleted',
      actorUid: 'admin',
      actorRole: 'admin',
      payload: {}
    });
    await insertDomainEventD1(db, {
      garageId: 'g1',
      aggregateType: 'subscriber',
      aggregateId: 'untouched',
      eventType: 'subscriber_created',
      actorUid: 'admin',
      actorRole: 'admin',
      payload: {}
    });

    const res = await harness.get('/api/garages/:id/subscribers/delta', {
      since: String(watermark), syncCursor: String(initialPayload.syncCursor)
    });

    expect(payloadOf(res).deletedIds).toEqual(['gone']);
    expect(payloadOf(res).deletionsTruncated).toBe(false);
  });

  it('uses database event order for late changes and exact watermark boundaries', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 's1', plateNumber: 'a 1', plateNumberRaw: 'a1', startDate: '2026-12-01', endDate: '2026-12-31', createdAt: 1, updatedAt: 1 });
    await insertSubscriber(db, { garageId: 'g1', id: 's2', plateNumber: 'b 2', plateNumberRaw: 'b2', startDate: '2026-12-01', endDate: '2026-12-31', createdAt: 1, updatedAt: 1 });
    const initialEvent = await insertDomainEventD1(db, {
      garageId: 'g1', aggregateType: 'subscriber', aggregateId: 's1', eventType: 'subscriber_created',
      actorUid: 'admin', actorRole: 'admin', payload: {}
    });
    const cursorRow = await db.prepare('SELECT rowid AS rowId FROM events WHERE eventId = ?').bind(initialEvent.eventId).first();
    const cursor = Number(cursorRow?.rowId);

    await db.prepare('UPDATE subscribers SET endDate = ?, updatedAt = ? WHERE garageId = ? AND id = ?')
      .bind('2027-01-31', 999, 'g1', 's1').run();
    await insertDomainEventD1(db, {
      garageId: 'g1', aggregateType: 'subscriber', aggregateId: 's1', eventType: 'subscriber_updated',
      actorUid: 'admin', actorRole: 'admin', payload: {}
    });
    await db.prepare('DELETE FROM subscribers WHERE garageId = ? AND id = ?').bind('g1', 's2').run();
    const deletedEvent = await insertDomainEventD1(db, {
      garageId: 'g1', aggregateType: 'subscriber', aggregateId: 's2', eventType: 'subscriber_deleted',
      actorUid: 'admin', actorRole: 'admin', payload: {}
    });
    await db.prepare('UPDATE events SET occurredAt = ? WHERE eventId = ?')
      .bind(new Date(1000).toISOString(), deletedEvent.eventId).run();

    const harness = createHarness('garage', 'g1');
    const first = await harness.get('/api/garages/:id/subscribers/delta', {
      since: '1000', syncCursor: String(cursor), limit: '1'
    });
    const firstPayload = payloadOf(first);
    expect(firstPayload.changed.map((subscriber: any) => subscriber.id)).toEqual(['s1']);
    expect(firstPayload.deletedIds).toEqual([]);
    expect(firstPayload.hasMore).toBe(true);
    expect(firstPayload.fullSyncRequired).toBe(false);
    expect(firstPayload.syncCursor).toBeGreaterThan(cursor);

    const second = await harness.get('/api/garages/:id/subscribers/delta', {
      since: '1000', syncCursor: String(cursor), limit: '1', cursor: firstPayload.nextCursor
    });
    const secondPayload = payloadOf(second);
    expect(secondPayload.changed).toEqual([]);
    expect(secondPayload.deletedIds).toEqual(['s2']);
    expect(secondPayload.hasMore).toBe(false);
    expect(secondPayload.syncCursor).toBeGreaterThan(firstPayload.syncCursor);
  });

  it('keeps a full-sync cursor safe when a write commits during the read', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 's1', plateNumberRaw: 'a1', createdAt: 1, updatedAt: 1 });
    const watermark = Date.now();
    const originalPrepare = db.prepare.bind(db);
    let injectWrite = true;
    (db as any).prepare = (sql: string) => {
      const statement = originalPrepare(sql);
      if (injectWrite && sql.includes('SELECT COUNT(*)')) {
        return { bind: () => ({ first: async () => {
          injectWrite = false;
          await insertSubscriber(db, {
            garageId: 'g1', id: 's2', plateNumber: 'b 2', plateNumberRaw: 'b2',
            createdAt: watermark - 1, updatedAt: watermark - 1
          });
          await insertDomainEventD1(db, {
            garageId: 'g1', aggregateType: 'subscriber', aggregateId: 's2', eventType: 'subscriber_created',
            actorUid: 'admin', actorRole: 'admin', payload: {}
          });
          return { n: 2 };
        } }) };
      }
      return statement;
    };

    const first = await subscribersDeltaDoor(db, 'g1', 0, 50, null, 'garage-subscribers-delta');
    const second = await subscribersDeltaDoor(
      db, 'g1', first.serverTime, 50, null, 'garage-subscribers-delta', first.syncCursor
    );

    expect(first.syncCursor).toBe(0);
    expect(second.changed.map((subscriber) => subscriber.id)).toEqual(['s2']);
  });

  it('forces a full resync for legacy numeric watermarks', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 'old', plateNumberRaw: 'old1', createdAt: 1, updatedAt: 1 });
    await insertSubscriber(db, { garageId: 'g1', id: 'new', plateNumberRaw: 'new1', createdAt: 2000, updatedAt: 2000 });

    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/garages/:id/subscribers/delta', { since: '1000' });
    const payload = payloadOf(res);

    expect(payload.fullSyncRequired).toBe(true);
    expect(payload.deletionsTruncated).toBe(true);
    expect(payload.changed.map((subscriber: any) => subscriber.id).sort()).toEqual(['new', 'old']);
    expect(typeof payload.syncCursor).toBe('number');
  });

  it('forces a full resync when the cursor is ahead of the event ledger', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 's1', plateNumberRaw: 'a1', createdAt: 1, updatedAt: 1 });

    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/garages/:id/subscribers/delta', {
      since: '1000', syncCursor: '999999'
    });
    const payload = payloadOf(res);

    expect(payload.fullSyncRequired).toBe(true);
    expect(payload.deletionsTruncated).toBe(true);
    expect(payload.changed.map((subscriber: any) => subscriber.id)).toEqual(['s1']);
    expect(payload.syncCursor).toBe(0);
  });

  it('forces a full resync when the cursor belongs to another garage', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 's1', plateNumberRaw: 'a1', createdAt: 1, updatedAt: 1 });
    await insertSubscriber(db, { garageId: 'g2', id: 's2', plateNumberRaw: 'b2', createdAt: 1, updatedAt: 1 });
    const foreignEvent = await insertDomainEventD1(db, {
      garageId: 'g1', aggregateType: 'subscriber', aggregateId: 's1', eventType: 'subscriber_created',
      actorUid: 'admin', actorRole: 'admin', payload: {}
    });
    await insertDomainEventD1(db, {
      garageId: 'g2', aggregateType: 'subscriber', aggregateId: 's2', eventType: 'subscriber_created',
      actorUid: 'admin', actorRole: 'admin', payload: {}
    });
    const foreignRow = await db.prepare('SELECT rowid AS rowId FROM events WHERE eventId = ?')
      .bind(foreignEvent.eventId).first();

    const harness = createHarness('garage', 'g2');
    const res = await harness.get('/api/garages/:id/subscribers/delta', {
      since: '1000', syncCursor: String(foreignRow?.rowId), __id: 'g2'
    });
    const payload = payloadOf(res);

    expect(payload.fullSyncRequired).toBe(true);
    expect(payload.deletionsTruncated).toBe(true);
    expect(payload.changed.map((subscriber: any) => subscriber.id)).toEqual(['s2']);
  });

  it('pages changed rows with the encoded cursor', async () => {
    for (let i = 0; i < 3; i += 1) {
      await insertSubscriber(db, { garageId: 'g1', id: `s${i}`, plateNumberRaw: `p${i}`, createdAt: 1_000 + i, updatedAt: 1_000 + i });
    }

    const harness = createHarness('garage', 'g1');
    const first = await harness.get('/api/garages/:id/subscribers/delta', { since: '0', limit: '2' });

    expect(payloadOf(first).changed).toHaveLength(2);
    expect(payloadOf(first).hasMore).toBe(true);
    expect(payloadOf(first).nextCursor).toBeTruthy();

    const second = await harness.get('/api/garages/:id/subscribers/delta', { since: '0', limit: '2', cursor: payloadOf(first).nextCursor });
    expect(payloadOf(second).changed).toHaveLength(1);
    expect(payloadOf(second).hasMore).toBe(false);
  });

  it('never leaks another garage subscribers', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 's1', plateNumberRaw: 'a1', createdAt: 1_000, updatedAt: 1_000 });
    await insertSubscriber(db, { garageId: 'g2', id: 's2', plateNumberRaw: 'b1', createdAt: 1_000, updatedAt: 1_000 });

    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/garages/:id/subscribers/delta', { since: '0' });

    expect(payloadOf(res).changed).toHaveLength(1);
    expect(payloadOf(res).changed[0].id).toBe('s1');
    expect(payloadOf(res).activeCount).toBe(1);
  });

  it('refuses a garage principal scoped to another garage', async () => {
    const harness = createHarness('garage', 'g2');
    const res = await harness.get('/api/garages/:id/subscribers/delta', { since: '0', __id: 'g1' });
    expect(res.status).toBe(403);
  });

  it('rejects a malformed since', async () => {
    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/garages/:id/subscribers/delta', { since: '-5' });
    expect(res.status).toBe(400);
    const badCursor = await harness.get('/api/garages/:id/subscribers/delta', { since: '0', syncCursor: '-1' });
    expect(badCursor.status).toBe(400);
    expect(badCursor.data.error).toBe('INVALID_SYNC_CURSOR');
  });
});
