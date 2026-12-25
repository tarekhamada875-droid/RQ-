import { beforeEach, describe, expect, it, vi } from 'vitest';


vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c: any, next: () => any) => next()),
}));
vi.mock('../cloudflareWorker', () => ({
  enforceWorkerFinancialRateLimit: vi.fn((_c: any, next: () => any) => next()),
}));

import { registerGarageCreate } from './create';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertDelegate } from '../db/repos/delegates';
import { computeLookupHash } from '../pinCrypto';
import { normalizeArabicNameKey } from '../garageIdentity';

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
  expect(handler).toBeDefined();
  return handler;
}

function buildContext(db: any, body: any) {
  return {
    env: { DB: db },
    get: (key: string) => (key === 'user' ? { role: 'admin', uid: 'admin-1', displayName: 'Admin' } : undefined),
    req: {
      json: async () => body,
      header: () => undefined,
    },
    json: (data: any, status?: number) => ({ data, status: status || 200 }),
  };
}

const CREATE_BODY = {
  name: 'جراج أحمد',
  phone: '+201000000001',
  pin: '12345',
  hourlyRate: 10,
  overnightRate: 20,
};

describe('POST /api/garages/create — server-enforced identity uniqueness (Phase 1.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects a duplicate garage NAME with GARAGE_NAME_TAKEN (400) through the real error mapper', async () => {
    const db = createTestD1();
    await insertGarage(db, {
      id: 'g-old', name: 'جراج أحمد', nameKey: normalizeArabicNameKey('جراج أحمد'),
      phone: '01999999999', status: 'approved',
      createdAt: new Date('2026-11-01T08:00:00.000Z').getTime(),
      updatedAt: new Date('2026-11-01T08:00:00.000Z').getTime(),
    });

    const res = await buildHandler()(buildContext(db, CREATE_BODY));
    expect(res.status).toBe(400);
    expect(res.data).toEqual({ success: false, error: 'GARAGE_NAME_TAKEN' });
  });

  it('rejects a normalized duplicate of a legacy garage without a saved name key', async () => {
    const db = createTestD1();
    await insertGarage(db, {
      id: 'g-legacy', name: 'جراج أحمد', nameKey: null,
      phone: '01999999999', status: 'approved',
      createdAt: new Date('2026-11-01T08:00:00.000Z').getTime(),
      updatedAt: new Date('2026-11-01T08:00:00.000Z').getTime(),
    });

    const res = await buildHandler()(buildContext(db, { ...CREATE_BODY, name: 'جراج احمد' }));
    expect(res.status).toBe(400);
    expect(res.data).toEqual({ success: false, error: 'GARAGE_NAME_TAKEN' });
  });

  it('rejects a phone owned by a DELEGATE with GARAGE_PHONE_TAKEN (400)', async () => {
    const db = createTestD1();
    await insertDelegate(db, {
      id: 'd-1', name: 'مندوب', phone: '+201000000001', status: 'active',
      createdAt: new Date('2026-11-01T08:00:00.000Z').getTime(),
      updatedAt: new Date('2026-11-01T08:00:00.000Z').getTime(),
    });

    const res = await buildHandler()(buildContext(db, CREATE_BODY));
    expect(res.status).toBe(400);
    expect(res.data).toEqual({ success: false, error: 'GARAGE_PHONE_TAKEN' });
  });

  it('rejects a garage with two zero rates', async () => {
    const db = createTestD1();
    const res = await buildHandler()(buildContext(db, { ...CREATE_BODY, hourlyRate: 0, overnightRate: 0 }));
    expect(res.status).toBe(400);
    expect(res.data).toEqual({ success: false, error: 'GARAGE_RATE_REQUIRED' });
  });

  it.each([
    { hourlyRate: 10, overnightRate: 0 },
    { hourlyRate: 0, overnightRate: 20 }
  ])('persists one paid rate: $hourlyRate hourly / $overnightRate overnight', async ({ hourlyRate, overnightRate }) => {
    const db = createTestD1();
    const res = await buildHandler()(buildContext(db, { ...CREATE_BODY, hourlyRate, overnightRate }));
    expect(res.status).toBe(200);
    const garage = await db.prepare('SELECT hourlyRate, overnightRate FROM garages WHERE id = ?').bind(res.data.id).first() as any;
    expect(garage).toMatchObject({ hourlyRate, overnightRate });
  });

  it('creates the garage when identity is free, persisting the normalized nameKey', async () => {
    const db = createTestD1();

    const res = await buildHandler()(buildContext(db, CREATE_BODY));
    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
    expect(typeof res.data.id).toBe('string');

    const garage = await db.prepare('SELECT name, nameKey, status FROM garages WHERE id = ?').bind(res.data.id).first() as any;
    expect(garage.name).toBe('جراج أحمد');
    expect(garage.nameKey).toBe(normalizeArabicNameKey('جراج أحمد'));
    expect(garage.nameKey).toBe('جراج احمد');
    expect(garage.status).toBe('approved');

    // The admin-supplied PIN is reserved for the new garage only — the
    // reservation's PRIMARY KEY is the lookup hash of the plaintext PIN.
    const reservation = await db.prepare('SELECT entityType, entityId FROM pin_reservations WHERE id = ?')
      .bind(computeLookupHash('12345')).first() as any;
    expect(reservation).toMatchObject({ entityType: 'garages', entityId: res.data.id });
  });
});
