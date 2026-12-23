import { beforeEach, describe, expect, it, vi } from 'vitest';

// Delegate create-garage PIN policy (2026-11-15): a delegate must never send
// or set a PIN — the Worker generates a unique one server-side, stores only
// its scrypt hash + lookup hash, and surfaces it to admin in the approval
// queue. An admin caller keeps supplying their own PIN.
//
// Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore transaction was
// deleted — PIN reservation now runs against real D1 rows (pin_reservations /
// private_pins) through createGarageDoor, so the harness seeds TestD1 instead
// of mocking the pin repository. Candidate PINs are scripted via the
// pinGeneration mock; availability checks stay REAL against D1.

vi.mock('./sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c: any, next: () => any) => next()),
}));
vi.mock('./cloudflareWorker', () => ({
  enforceWorkerFinancialRateLimit: vi.fn((_c: any, next: () => any) => next()),
}));

const pinCandidates: string[] = [];

vi.mock('./pinGeneration', () => ({
  generateUniquePin: vi.fn(async (checkAvailability: (pin: string) => Promise<{ taken: boolean }>) => {
    for (const candidate of pinCandidates) {
      const result = await checkAvailability(candidate);
      if (!result.taken) return { pin: candidate, attempts: 1, usedFallback: false };
    }
    throw new Error('PIN_GENERATION_EXHAUSTED');
  }),
}));

import { registerGarageCreate } from './garageRoutes/create';
import { createTestD1 } from './db/testD1';
import { insertGarage } from './db/repos/garages';
import { saveEntityPinD1 } from './db/writePort/pinRepo';
import { computeLookupHash } from './pinCrypto';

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

function delegateContext(db: any, body: Record<string, unknown>) {
  return {
    env: { DB: db },
    get: (key: string) => key === 'user' ? {
      role: 'delegate',
      uid: 'delegate-uid-1',
      entityId: 'delegate-entity-1',
      displayName: 'Test Delegate',
    } : undefined,
    req: {
      json: async () => body,
      header: () => undefined,
    },
    json: (data: any, status?: number) => ({ data, status: status || 200 }),
  };
}

function adminContext(db: any, body: Record<string, unknown>) {
  return {
    env: { DB: db },
    get: (key: string) => key === 'user' ? {
      role: 'admin',
      uid: 'admin-uid-1',
      displayName: 'Test Admin',
    } : undefined,
    req: {
      json: async () => body,
      header: () => undefined,
    },
    json: (data: any, status?: number) => ({ data, status: status || 200 }),
  };
}

const DELEGATE_BODY = { name: 'Test Garage', hourlyRate: 10, overnightRate: 50 };

async function reservationFor(db: any, pin: string) {
  return db.prepare('SELECT entityType, entityId FROM pin_reservations WHERE id = ?')
    .bind(computeLookupHash(pin)).first() as any;
}

beforeEach(() => {
  pinCandidates.length = 0;
  vi.clearAllMocks();
});

describe('delegate create-garage PIN policy (2026-11-15)', () => {
  it('rejects a delegate request that includes a pin field', async () => {
    const db = createTestD1();
    const handler = buildHandler();

    const response = await handler(delegateContext(db, { ...DELEGATE_BODY, pin: '12345' }));

    expect(response.status).toBe(400);
    expect(response.data).toEqual({ success: false, error: 'DELEGATE_CANNOT_SET_PIN' });
    // Critical: PIN availability must not even run when the request is
    // rejected upfront — no reservation may exist for the supplied PIN.
    const count = await db.prepare('SELECT COUNT(*) AS n FROM pin_reservations').first() as any;
    expect(Number(count.n)).toBe(0);
  });

  it('treats empty-string pin field same as omitted (proceeds with generation)', async () => {
    // An empty string is the same as not sending a pin field. The route
    // checks `pin !== ''` so empty string falls through to the generation
    // path. This is intentional — a delegate who accidentally submits an
    // empty pin field should NOT be rejected; the server just generates
    // one. The strict rejection only fires when the delegate tries to
    // SET a non-empty pin value.
    pinCandidates.push('54321');
    const db = createTestD1();

    const response = await buildHandler()(delegateContext(db, { ...DELEGATE_BODY, pin: '' }));

    expect(response.status).toBe(200);
    expect(response.data.success).toBe(true);
  });

  it('generates a server-side PIN when delegate omits pin field', async () => {
    pinCandidates.push('54321');
    const db = createTestD1();

    const response = await buildHandler()(delegateContext(db, DELEGATE_BODY));

    expect(response.status).toBe(200);
    expect(response.data.success).toBe(true);
    const garageId = response.data.id;

    // The garage is pending and owned by the delegate.
    const garage = await db.prepare('SELECT status, createdByDelegateId FROM garages WHERE id = ?').bind(garageId).first() as any;
    expect(garage).toMatchObject({ status: 'pending', createdByDelegateId: 'delegate-entity-1' });

    // The generated PIN is reserved for the new garage...
    const reservation = await reservationFor(db, '54321');
    expect(reservation).toMatchObject({ entityType: 'garages', entityId: garageId });

    // ...but the plaintext PIN is never persisted — private_pins holds the
    // scrypt hash only.
    const privatePin = await db.prepare('SELECT pin FROM private_pins WHERE id = ?').bind(garageId).first() as any;
    expect(privatePin?.pin).toBeTruthy();
    expect(String(privatePin.pin)).not.toBe('54321');
  });

  it('retries PIN generation when the first candidate is taken', async () => {
    const db = createTestD1();
    await insertGarage(db, {
      id: 'g-existing', name: 'Existing Garage', status: 'approved',
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    await saveEntityPinD1(db, 'garages', 'g-existing', '11111');
    // First two candidates collide with the taken PIN, third is free. The
    // create-garage door then re-verifies the generated PIN against D1 too.
    pinCandidates.push('11111', '11111', '22222');

    const response = await buildHandler()(delegateContext(db, DELEGATE_BODY));

    expect(response.status).toBe(200);
    expect(response.data.success).toBe(true);

    // The third candidate is the one reserved for the new garage; the
    // pre-existing reservation is untouched.
    const reservation = await reservationFor(db, '22222');
    expect(reservation).toMatchObject({ entityType: 'garages', entityId: response.data.id });
    const existing = await reservationFor(db, '11111');
    expect(existing).toMatchObject({ entityType: 'garages', entityId: 'g-existing' });
  });

  it('ignores delegate-supplied referrer and nomination fields', async () => {
    pinCandidates.push('54321');
    const db = createTestD1();

    const response = await buildHandler()(delegateContext(db, {
      ...DELEGATE_BODY,
      createdByDelegateId: 'spoof-delegate',
      createdByDelegateName: 'Spoof Delegate',
      referrerId: 'spoof-referrer',
      referrerName: 'Spoof Referrer',
      referredByGarageId: 'spoof-garage',
      referredByGarageName: 'Spoof Garage',
    }));

    expect(response.status).toBe(200);
    const garage = await db.prepare(
      'SELECT createdByDelegateId, createdByDelegateName, referrerId, referrerName, referredByGarageId, referredByGarageName, referredAt FROM garages WHERE id = ?'
    ).bind(response.data.id).first() as any;
    expect(garage).toMatchObject({
      createdByDelegateId: 'delegate-entity-1',
      createdByDelegateName: 'Test Delegate',
      referrerId: 'delegate-entity-1',
      referrerName: 'Test Delegate',
      referredByGarageId: null,
      referredByGarageName: null,
      referredAt: null,
    });
  });

  it('admin caller path is unchanged — admin-supplied pin is used', async () => {
    const db = createTestD1();

    const response = await buildHandler()(adminContext(db, {
      name: 'Admin Created Garage',
      hourlyRate: 15,
      overnightRate: 75,
      pin: '99988',
    }));

    expect(response.status).toBe(200);
    expect(response.data.success).toBe(true);

    // The admin's own PIN is reserved for the new garage (server-side
    // generation never ran — the scripted candidate pool stayed untouched).
    const reservation = await reservationFor(db, '99988');
    expect(reservation).toMatchObject({ entityType: 'garages', entityId: response.data.id });
  });
});
