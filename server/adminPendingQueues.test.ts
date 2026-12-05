import { afterEach, describe, expect, it, vi } from 'vitest';

// Phase 1 regression (owner connected-audit findings #1 + #2, 2026-12-05):
// the admin's pending-garage queue used to be DERIVED from the paginated UI
// list (first 50 garages by __name__), so pending garages outside the loaded
// pages silently vanished from the Requests queue and the tab badge — and
// fetch errors were swallowed into a false "all clear" on the money queue.
// GET /api/admin/pending-queues
// queries both collections DIRECTLY by status and reports explicit hasMore
// flags, so the queue is complete regardless of what the UI list loaded.

vi.mock('./firebaseAdmin', () => ({
  adminDb: {
    doc: vi.fn((path: string) => ({ path })),
    collection: vi.fn(),
    getAll: vi.fn(),
  },
}));
vi.mock('./sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
  sessionIndexPath: () => '',
}));

import { registerAdminPendingQueues } from './adminPendingQueues';
import { adminDb } from './firebaseAdmin';

afterEach(() => vi.clearAllMocks());

const adminDbMock = vi.mocked(adminDb, true);

function buildContext(role = 'admin') {
  return {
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

describe('GET /api/admin/pending-queues', () => {
  it('returns pending garages queried directly by status — a pending garage beyond any UI page still appears', async () => {
    // The UI list only ever loaded the first 50 garages by __name__; this
    // pending one sits at position 61. The endpoint must still see it.
    const pendingGarageBeyondPage = { id: 'garage-61', data: () => ({ name: 'جراج متأخر', status: 'pending', createdAt: { toMillis: () => 1700000000000 } }) };
    // Shared credit-request query: empty page.
    adminDbMock.collection.mockImplementation(((name: string) => {
      const chain: any = {
        where: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        get: async () => ({ docs: name === 'garages' ? [pendingGarageBeyondPage] : [] }),
      };
      return chain;
    }) as any);

    const handler = createHarness();
    const res = await handler(buildContext());

    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
    expect(res.data.pendingGarages).toHaveLength(1);
    expect(res.data.pendingGarages[0]).toMatchObject({ id: 'garage-61', name: 'جراج متأخر' });
    expect(res.data.garagesHasMore).toBe(false);
    expect(res.data.creditRequests).toEqual([]);
    expect(res.data.creditRequestsHasMore).toBe(false);
  });

  it('flags garagesHasMore when the pending garage queue exceeds its cap instead of silently truncating', async () => {
    // 201 docs → cap 200 + explicit hasMore.
    const docs = Array.from({ length: 201 }, (_, i) => ({
      id: `garage-${i}`,
      data: () => ({ name: `جراج ${i}`, status: 'pending' }),
    }));
    adminDbMock.collection.mockImplementation(((name: string) => {
      const chain: any = {
        where: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        get: async () => ({ docs: name === 'garages' ? docs : [] }),
      };
      return chain;
    }) as any);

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
