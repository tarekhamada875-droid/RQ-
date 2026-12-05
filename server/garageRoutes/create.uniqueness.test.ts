import { afterEach, describe, expect, it, vi } from 'vitest';

// Phase 1.3 wiring test (owner connected-audit fix plan, 2026-12-05):
// POST /api/garages/create must reject duplicate garage identities with
// distinct error codes, resolved through the REAL mapDomainErrorToStatus so
// the client contract (error === code) is pinned. Uniqueness is checked
// INSIDE the create transaction (race-safe), and the stored garage doc
// carries the normalized `nameKey` the guard queries against.

vi.mock('../firebaseAdmin', () => ({ adminDb: {} }));
vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c: any, next: () => any) => next()),
}));
vi.mock('../cloudflareWorker', () => ({
  enforceWorkerFinancialRateLimit: vi.fn((_c: any, next: () => any) => next()),
}));
vi.mock('../domain/authorization', () => ({
  canSubmitGarageApplication: vi.fn(() => true),
}));
vi.mock('../domain/prepaidCreditLedger', () => ({
  grantTrialCredits: vi.fn(() => ({ ok: true, value: { entry: {}, balance: 50 } })),
  materializeCreditLedgerEntry: vi.fn(() => ({ ok: true, value: { entryId: 'ledger-1' } })),
}));
vi.mock('../workerMaintenance', () => ({
  MAINTAINED_SUMMARY_VERSION: 1,
  maintainedGarageSummaryRef: vi.fn(() => ({ path: 'maintained/garage-summary/new-garage-id' })),
  writeMaintainedAdminDelta: vi.fn(),
}));
vi.mock('../idempotency', () => ({
  checkIdempotencyInTransaction: vi.fn(async () => ({ isDuplicate: false })),
  createRequestFingerprint: vi.fn(() => 'fp'),
  storeIdempotencyInTransaction: vi.fn(),
}));
vi.mock('../pinCrypto', () => ({
  computeLookupHash: vi.fn(() => 'hash'),
  normalizePhone: vi.fn((p: string) => p),
}));
vi.mock('../pinRepository', () => ({
  checkPinAvailabilityAcrossAll: vi.fn(async () => ({ taken: false })),
  saveEntityPinInTransaction: vi.fn(),
}));
vi.mock('../pinGeneration', () => ({ generateUniquePin: vi.fn() }));
vi.mock(import('../validation'), async (importOriginal) => {
  // Partial mock: helpers.ts (deliberately NOT mocked) needs the real
  // ValidationError class for its instanceof check.
  const actual: any = await importOriginal();
  return {
    ...actual,
    validateIdempotencyKey: vi.fn(() => undefined),
    validateNewPin: vi.fn((p: string) => p),
    validateNumber: vi.fn((v: any) => Number(v)),
    validateString: vi.fn((v: any) => v),
    sanitizePayload: vi.fn((body: any, keys: string[]) => {
      const out: any = {};
      for (const k of keys) {
        if (body && body[k] !== undefined) out[k] = body[k];
      }
      return out;
    }),
  };
});
vi.mock('../activityLogWriter', () => ({
  buildActivityLogEntry: vi.fn(() => ({ log: true })),
}));
// NOTE: ../routes/helpers is NOT mocked \u2014 the real mapDomainErrorToStatus
// must map GARAGE_NAME_TAKEN / GARAGE_PHONE_TAKEN to 400 with the raw code
// as message (the client maps codes to Arabic strings).

import { registerGarageCreate } from './create';
import { adminDb } from '../firebaseAdmin';

afterEach(() => vi.clearAllMocks());

type QueryMeta = { collection: string; field?: string; value?: string };

function docsOf(docs: Array<{ id: string; name?: string }>) {
  return { docs: docs.map((d) => ({ id: d.id, data: () => ({ name: d.name || '' }) })) };
}

function buildContext(body: any) {
  return {
    get: (key: string) => (key === 'user' ? { role: 'admin', uid: 'admin-1', displayName: 'Admin' } : undefined),
    req: {
      json: async () => body,
      header: () => undefined,
    },
    json: (data: any, status?: number) => ({ data, status: status || 200 }),
  };
}

function createHarness(resolver: (meta: QueryMeta) => any) {
  const setCalls: Array<{ ref: any; data: any }> = [];
  const t = {
    get: async (q: any) => (q && q.__meta ? resolver(q.__meta as QueryMeta) : { exists: false, data: () => ({}) }),
    set: vi.fn((ref: any, data: any) => setCalls.push({ ref, data })),
    update: vi.fn(),
  };
  const adminDbImpl: any = {
    collection: (name: string) => {
      const make = (field?: string, value?: string): any => ({
        __meta: { collection: name, field, value } as QueryMeta,
        where: (f: string, _op: string, v: string) => make(f, v),
        limit: () => make(field, value),
        doc: () => ({ id: 'new-garage-id', path: `${name}/new-garage-id` }),
        get: async () => resolver({ collection: name, field, value }),
      });
      return make();
    },
    doc: (path: string) => ({ path }),
    runTransaction: async (fn: any) => fn(t),
  };
  // Inject the mock adminDb into the module under test.
  Object.assign(adminDb, adminDbImpl);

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
  return { handler, t, setCalls };
}

const CREATE_BODY = {
  name: '\u062c\u0631\u0627\u062c \u0623\u062d\u0645\u062f',
  phone: '+201000000001',
  pin: '12345',
  hourlyRate: 10,
  overnightRate: 20,
};

describe('POST /api/garages/create \u2014 server-enforced identity uniqueness (Phase 1.3)', () => {
  it('rejects a duplicate garage NAME with GARAGE_NAME_TAKEN (400) through the real error mapper', async () => {
    const { handler } = createHarness((meta) => {
      if (meta.collection === 'garages' && meta.field === 'nameKey') {
        return docsOf([{ id: 'g-old', name: '\u062c\u0631\u0627\u062c \u0642\u062f\u064a\u0645' }]);
      }
      return docsOf([]);
    });

    const res = await handler(buildContext(CREATE_BODY));
    expect(res.status).toBe(400);
    expect(res.data).toEqual({ success: false, error: 'GARAGE_NAME_TAKEN' });
  });

  it('rejects a phone owned by a DELEGATE with GARAGE_PHONE_TAKEN (400)', async () => {
    const { handler } = createHarness((meta) => {
      if (meta.collection === 'delegates' && meta.field === 'phone') {
        return docsOf([{ id: 'd-1', name: '\u0645\u0646\u062f\u0648\u0628' }]);
      }
      return docsOf([]);
    });

    const res = await handler(buildContext(CREATE_BODY));
    expect(res.status).toBe(400);
    expect(res.data).toEqual({ success: false, error: 'GARAGE_PHONE_TAKEN' });
  });

  it('creates the garage when identity is free, persisting the normalized nameKey', async () => {
    const { handler, setCalls } = createHarness(() => docsOf([]));

    const res = await handler(buildContext(CREATE_BODY));
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ success: true, id: 'new-garage-id' });

    const garageWrite = setCalls.find((c) => c.ref?.path === 'garages/new-garage-id');
    expect(garageWrite).toBeDefined();
    expect(garageWrite!.data.nameKey).toBe('\u062c\u0631\u0627\u062c \u0627\u062d\u0645\u062f');
    expect(garageWrite!.data.name).toBe('\u062c\u0631\u0627\u062c \u0623\u062d\u0645\u062f');
  });
});
