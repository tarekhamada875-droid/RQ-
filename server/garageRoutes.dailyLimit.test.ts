import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCairoDayBounds } from './projections';

// Delegate daily garage-creation limit (3 per Cairo-local calendar day).
//
// Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore count query was
// deleted — the quota is now counted against real D1 rows inside
// createGarageDoor (createdByDelegateId + Cairo day bounds supplied by the
// route), so the harness seeds TestD1 instead of mocking collections.

vi.mock('./firebaseAdmin', () => ({ adminDb: {} }));
vi.mock('./sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c: any, next: () => any) => next()),
}));
vi.mock('./cloudflareWorker', () => ({
  enforceWorkerFinancialRateLimit: vi.fn((_c: any, next: () => any) => next()),
}));

import { registerGarageCreate } from './garageRoutes/create';
import { createTestD1 } from './db/testD1';
import { insertGarage } from './db/repos/garages';

function buildHandler() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1];
      if (typeof handler === 'function') routes.set(`${String(method).toUpperCase()} ${path}`, handler as (context: any) => Promise<any>);
      return app;
    }
  });
  registerGarageCreate(app);
  const handler = routes.get('POST /api/garages/create')!;
  expect(handler).toBeTypeOf('function');
  return handler;
}

function delegateContext(db: any, body: Record<string, unknown>) {
  return {
    env: { DB: db },
    get: (key: string) => key === 'user' ? {
      role: 'delegate',
      uid: 'delegate-1',
      entityId: 'delegate-1',
      displayName: 'Delegate',
    } : undefined,
    req: {
      json: async () => body,
      header: () => undefined,
    },
    json: (body: unknown, status = 200) => ({ body, status }),
  };
}

async function seedDelegateGarages(db: any, count: number, createdAt: number) {
  for (let i = 0; i < count; i++) {
    await insertGarage(db, {
      id: `g-${i}`, name: `Garage ${i}`, status: 'pending',
      createdByDelegateId: 'delegate-1', createdAt, updatedAt: createdAt,
    });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('delegate daily garage creation limit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the full Cairo-local calendar day during standard time', async () => {
    vi.useFakeTimers();
    // 00:30 in Cairo on 11 December 2026 (UTC+02:00).
    vi.setSystemTime(new Date('2026-12-10T22:30:00.000Z'));

    const db = createTestD1();
    await seedDelegateGarages(db, 3, getCairoDayBounds('2026-12-11').start.getTime());

    const response = await buildHandler()(delegateContext(db, {
      name: 'Test Garage',
      // No `pin` field — delegates no longer send or set PINs (2026-11-15
      // PIN policy). The Worker generates the PIN server-side for delegate
      // requests. This test exercises the daily-creation-limit path, which
      // fires before PIN generation; the absence of a PIN field is now the
      // delegate contract.
      idempotencyKey: 'create-garage-at-boundary',
    }));

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ success: false, error: 'DELEGATE_DAILY_GARAGE_LIMIT_REACHED' });
    const count = await db.prepare('SELECT COUNT(*) AS n FROM garages').first() as any;
    expect(Number(count.n)).toBe(3);
  });

  it('still allows the creation under the limit within the same Cairo day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T22:30:00.000Z'));

    const db = createTestD1();
    await seedDelegateGarages(db, 2, getCairoDayBounds('2026-12-11').start.getTime());

    const response = await buildHandler()(delegateContext(db, {
      name: 'Test Garage',
      idempotencyKey: 'create-garage-under-limit',
    }));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true });
    // The new garage is pending and charged no trial credits.
    const garage = await db.prepare('SELECT status, isTrial, credits FROM garages WHERE id = ?').bind(response.body.id).first() as any;
    expect(garage.status).toBe('pending');
    expect(Number(garage.isTrial)).toBe(0);
    expect(Number(garage.credits)).toBe(0);
  });
});
