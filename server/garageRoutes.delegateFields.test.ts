import { describe, expect, it, vi } from 'vitest';

// Mock the module delegateRoutes used to import directly; the D1-only route
// no longer touches Firestore.
vi.mock('./firebaseAdmin', () => ({
  adminDb: {
    collection: vi.fn(),
    doc: vi.fn(),
    runTransaction: vi.fn(),
  },
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { registerDelegateRoutes } from './delegateRoutes';
import { createTestD1 } from './db/testD1';
import { insertDelegate } from './db/repos/delegates';

type TestD1 = ReturnType<typeof createTestD1>;

function createDelegateRoutesHarness() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1];
      if (typeof handler === 'function') routes.set(`${String(method).toUpperCase()} ${path}`, handler as (context: any) => Promise<any>);
      return app;
    }
  });

  registerDelegateRoutes(app);

  return {
    create: routes.get('POST /api/delegates/create')!,
    update: routes.get('POST /api/delegates/update')!
  };
}

function context(db: TestD1, body: Record<string, unknown>) {
  return {
    env: { DB: db },
    get: (key: string) => key === 'user' ? { role: 'admin', uid: 'admin-1' } : undefined,
    req: {
      json: async () => body,
      header: () => undefined,
      param: () => 'delegate-1'
    },
    json: (responseBody: unknown, status = 200) => ({ body: responseBody, status })
  };
}

describe('retired delegate commission configuration', () => {
  it('creates delegates with only the canonical commission totals', async () => {
    const db = createTestD1();
    const harness = createDelegateRoutesHarness();
    const response = await harness.create(context(db, { name: 'مندوب اختبار', phone: '01000000000', pin: '12345' }));

    expect(response.status).toBe(200);
    const body = response.body as any;
    expect(body.success).toBe(true);
    expect(typeof body.id).toBe('string');
    const created = await db.prepare(
      'SELECT totalCommissionEarned, totalRechargedAmount, extraJson FROM delegates WHERE id = ?'
    ).bind(body.id).first() as any;
    expect(Number(created.totalCommissionEarned)).toBe(0);
    expect(Number(created.totalRechargedAmount)).toBe(0);
    expect(created.extraJson ?? '').not.toContain('commissionRate');
    expect(created.extraJson ?? '').not.toContain('commissions');
    expect(created.extraJson ?? '').not.toContain('totalEarned');
  });

  it.each(['commissionRate', 'commissions', 'balance', 'totalEarned'])(
    'rejects retired field %s during delegate creation',
    async (field) => {
      const db = createTestD1();
      const harness = createDelegateRoutesHarness();
      const response = await harness.create(context(db, {
        name: 'مندوب اختبار',
        phone: '01000000000',
        pin: '12345',
        [field]: field === 'commissions' ? { daily: 5 } : 10
      }));

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ success: false, error: 'RETIRED_DELEGATE_FIELD', field });
      const rows = await db.prepare('SELECT id FROM delegates').all();
      expect(rows.results ?? []).toHaveLength(0);
    }
  );

  it.each(['commissionRate', 'commissions', 'balance', 'totalEarned'])(
    'rejects retired field %s during delegate updates',
    async (field) => {
      const db = createTestD1();
      const harness = createDelegateRoutesHarness();
      const response = await harness.update(context(db, {
        id: 'delegate-1',
        [field]: field === 'commissions' ? { daily: 5 } : 10
      }));

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ success: false, error: 'RETIRED_DELEGATE_FIELD', field });
      const rows = await db.prepare('SELECT id FROM delegates').all();
      expect(rows.results ?? []).toHaveLength(0);
    }
  );

  describe('phone normalization on update (audit N9 parity)', () => {
    it('stores the canonical phone form, same as the create route', async () => {
      const db = createTestD1();
      await insertDelegate(db, {
        id: 'delegate-1', name: 'مندوب اختبار', phone: '01000000000', status: null,
        totalCommissionEarned: 0, totalRechargedAmount: 0, createdAt: Date.now(), updatedAt: Date.now()
      });
      const harness = createDelegateRoutesHarness();
      const response = await harness.update(context(db, {
        id: 'delegate-1',
        phone: ' 010-1234 5678 '
      }));

      expect(response.status).toBe(200);
      const updated = await db.prepare('SELECT phone FROM delegates WHERE id = ?').bind('delegate-1').first() as any;
      expect(updated).toMatchObject({ phone: '01012345678' });
    });

    it('keeps the leading + and normalizes Arabic-Indic digits', async () => {
      const db = createTestD1();
      await insertDelegate(db, {
        id: 'delegate-1', name: 'مندوب اختبار', phone: '01000000000', status: null,
        totalCommissionEarned: 0, totalRechargedAmount: 0, createdAt: Date.now(), updatedAt: Date.now()
      });
      const harness = createDelegateRoutesHarness();
      await harness.update(context(db, { id: 'delegate-1', phone: '+٢٠ 100 123 4567' }));
      const updated = await db.prepare('SELECT phone FROM delegates WHERE id = ?').bind('delegate-1').first() as any;
      expect(updated).toMatchObject({ phone: '+201001234567' });
    });
  });
});
