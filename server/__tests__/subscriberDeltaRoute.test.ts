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

  it('returns only rows changed after the watermark, including legacy rows without updatedAt', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 'old', plateNumberRaw: 'old1', createdAt: 1_000 });
    await insertSubscriber(db, { garageId: 'g1', id: 'new', plateNumberRaw: 'new1', createdAt: 1_000, updatedAt: 9_000 });

    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/garages/:id/subscribers/delta', { since: '5000' });

    expect(payloadOf(res).changed.map((s: any) => s.id)).toEqual(['new']);
    expect(payloadOf(res).activeCount).toBe(2);
  });

  it('returns subscriber_deleted ids from the event ledger after the watermark', async () => {
    await insertSubscriber(db, { garageId: 'g1', id: 'kept', plateNumberRaw: 'kept1', createdAt: 1_000, updatedAt: 1_000 });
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

    const harness = createHarness('garage', 'g1');
    const res = await harness.get('/api/garages/:id/subscribers/delta', { since: String(watermark) });

    expect(payloadOf(res).deletedIds).toEqual(['gone']);
    expect(payloadOf(res).deletionsTruncated).toBe(false);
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
  });
});
