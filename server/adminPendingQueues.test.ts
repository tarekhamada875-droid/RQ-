import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../server/db/testD1';
import { insertGarage } from '../server/db/repos/garages';


vi.mock('../server/sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
  sessionIndexPath: () => '',
}));

import { registerAdminPendingQueues } from '../server/adminPendingQueues';

let db: TestD1;

beforeEach(() => {
  db = createTestD1();
});

function buildContext(role = 'admin') {
  return {
    env: { DB: db },
    get: (key: string) => (key === 'user' ? { role, uid: 'admin-1' } : undefined),
    req: { query: {} },
    json: (data: any, status?: number) => ({ data, status: status || 200 }),
  };
}

function createHarness() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1];
      if (typeof handler === 'function') routes.set(`${String(method).toUpperCase()} ${path}`, handler as (context: any) => Promise<any>);
      return app;
    }
  });
  registerAdminPendingQueues(app);
  const handler = routes.get('GET /api/admin/pending-queues')!;
  expect(handler).toBeDefined();
  return handler;
}

async function seedPendingGarage(id: string, createdAt: number) {
  await insertGarage(db, { id, name: `جراج ${id}` });
  await db.prepare("UPDATE garages SET status = 'pending', createdAt = ? WHERE id = ?").bind(createdAt, id).run();
}

describe('GET /api/admin/pending-queues', () => {
  it('returns pending garages queried directly by status — a pending garage beyond any UI page still appears', async () => {
    // The UI list only ever loaded the first 50 garages by __name__; this
    // pending one sits at position 61. The endpoint must still see it.
    await seedPendingGarage('garage-61', 1700000000000);

    const handler = createHarness();
    const res = await handler(buildContext());

    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
    expect(res.data.pendingGarages).toHaveLength(1);
    expect(res.data.pendingGarages[0]).toMatchObject({ id: 'garage-61', status: 'pending' });
    expect(res.data.garagesHasMore).toBe(false);
    expect(res.data.garagePaymentRequests).toEqual([]);
    expect(res.data.garagePaymentRequestsHasMore).toBe(false);
  });

  it('flags garagesHasMore when the pending garage queue exceeds its cap instead of silently truncating', async () => {
    // 201 docs → cap 200 + explicit hasMore.
    for (let index = 0; index < 201; index += 1) {
      await seedPendingGarage(`garage-${index}`, 1700000000000 + index);
    }

    const handler = createHarness();
    const res = await handler(buildContext());

    expect(res.data.pendingGarages).toHaveLength(200);
    expect(res.data.garagesHasMore).toBe(true);
  });

  it('rejects non-admin callers with 403', async () => {
    const handler = createHarness();
    const res = await handler(buildContext('delegate'));
    expect(res.status).toBe(403);
    expect(res.data.success).toBe(false);
  });
});
