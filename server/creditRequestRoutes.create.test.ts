import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from './db/testD1';
import { insertGarage } from './db/repos/garages';

// Audit regression (2026-11-21): creating a credit request used a
// check-then-set outside any transaction — two concurrent requests for the
// same garage both passed the "no pending request" check, both committed, and
// the admin could approve both — a double credit grant. The creation takes a
// per-garage lock row (credit_request_locks, PRIMARY KEY = garageId) and a
// concurrent create collides on the insert and gets a clean 409 instead of a
// second pending request. Firebase erasure PR 2 batch 8: D1 is the only
// backend, so these tests drive the real D1 door.

vi.mock('./sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
  sessionIndexPath: () => '',
}));

import { registerCreditRequestRoutes } from './creditRequestRoutes';

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertGarage(db, { id: 'garage-1', name: 'جراج الاختبار', billingModel: 'prepaid_credits' });
  await db.prepare('UPDATE garages SET createdByDelegateId = ? WHERE id = ?').bind('delegate-1', 'garage-1').run();
});

function buildContext() {
  return {
    env: { DB: db },
    get: (key: string) => (key === 'user' ? {
      role: 'delegate',
      uid: 'uid-1',
      entityId: 'delegate-1',
      displayName: 'المندوب'
    } : undefined),
    req: { json: async () => ({ garageId: 'garage-1', amount: 100 }) },
    json: (data: any, status?: number) => ({ data, status: status || 200 })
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
  registerCreditRequestRoutes(app);
  const createHandler = routes.get('POST /api/delegates/credit-requests')!;
  expect(createHandler).toBeDefined();
  return { createHandler, context: buildContext() };
}

describe('POST /api/delegates/credit-requests — one pending request per garage (audit 2026-11-21)', () => {
  it('creates the request and the lock row in one guarded write', async () => {
    const { createHandler, context } = createHarness();

    const response = await createHandler(context);

    expect(response.status).toBe(200);
    expect(response.data.success).toBe(true);
    expect(typeof response.data.id).toBe('string');
    const requestRow = await db.prepare('SELECT * FROM credit_requests WHERE garageId = ?').bind('garage-1').first() as any;
    expect(requestRow).toBeTruthy();
    expect(requestRow.status).toBe('pending');
    expect(requestRow.amount).toBe(100);
    expect(requestRow.delegateId).toBe('delegate-1');
    const lockRow = await db.prepare('SELECT * FROM credit_request_locks WHERE id = ?').bind('garage-1').first() as any;
    expect(lockRow).toBeTruthy();
    expect(lockRow.requestId).toBe(requestRow.id);
  });

  it('returns 409 without writing when the per-garage lock is already held', async () => {
    const now = Date.now();
    await db.prepare('INSERT INTO credit_request_locks (id, requestId, createdAt) VALUES (?, ?, ?)').bind('garage-1', 'other-request', now).run();
    const { createHandler, context } = createHarness();

    const response = await createHandler(context);

    expect(response.status).toBe(409);
    expect(response.data).toEqual({ success: false, error: 'PENDING_REQUEST_EXISTS' });
    const requestRows = await db.prepare('SELECT id FROM credit_requests WHERE garageId = ?').bind('garage-1').all();
    expect(requestRows.results || []).toHaveLength(0);
  });

  it('returns 409 before touching the lock when a pending request already exists', async () => {
    const now = Date.now();
    await db.prepare(
      `INSERT INTO credit_requests (id, garageId, garageName, delegateId, delegateName, amount, status, createdAt)
       VALUES ('legacy-req', 'garage-1', 'جراج الاختبار', 'delegate-1', 'المندوب', 100, 'pending', ?)`
    ).bind(now).run();
    const { createHandler, context } = createHarness();

    const response = await createHandler(context);

    expect(response.status).toBe(409);
    expect(response.data.error).toBe('PENDING_REQUEST_EXISTS');
    // The guard short-circuits before the lock path is consulted.
    const lockRows = await db.prepare('SELECT id FROM credit_request_locks WHERE id = ?').bind('garage-1').all();
    expect(lockRows.results || []).toHaveLength(0);
  });
});
