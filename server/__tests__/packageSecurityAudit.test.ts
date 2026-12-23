/**
 * Deep-audit security tests for the offline-package flow (no payment
 * gateway): the server is the sole writer of package state and records
 * revenue = priceEgp for every activation, so concurrency and integrity
 * bugs here directly cost money or fabricate commission. Each test pins
 * one finding from the audit:
 *
 *   F1  — approve route requires an idempotency key (replay → double sale)
 *   F2  — concurrent approves produce exactly ONE sale
 *   F3  — concurrent approve + reject produce exactly ONE final state
 *   F4  — concurrent activations stack days (no lost-update on packageEndsAt)
 *   F5  — concurrent package requests produce exactly ONE pending row
 *   F6  — a bogus delegate id records no commission
 *   F7  — approve whose activation fails reverts the request to pending
 *   F8  — COALESCE commission accumulator (NULL + N = NULL was erasing payouts)
 *   F9  — composite cursor: same-millisecond rows are not skipped at page bounds
 *   F10 — malformed delegateId / idempotencyKey → 400, not an uncaught 500
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertDelegate } from '../db/repos/delegates';
import { firstRow } from '../db/repos/rows';
import {
  savePackageCatalogD1,
  activatePackageDoor,
  approvePackageRequestDoor,
  rejectPackageRequestDoor,
  createPackageRequestDoor,
  listPackageSalesD1,
  listGaragePackageSalesD1,
  listDelegatePackageSalesD1,
  decodePackageSalesCursor,
} from '../db/writePort/packageWrites';

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
}));

import { registerPackageRoutes } from '../packageRoutes';

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTOR = { actorUid: 'admin-1', actorRole: 'admin' as const };

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'approved', createdByDelegateId: 'd1', createdAt: 1, updatedAt: 1 });
  await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, availableToDelegates: true },
  ]);
});

async function garageEndsAt(): Promise<number> {
  const row = await firstRow(db, 'SELECT packageEndsAt FROM garages WHERE id = ?', 'g1');
  return Number(row?.packageEndsAt ?? 0);
}

async function saleCount(): Promise<number> {
  const row = await firstRow(db, 'SELECT COUNT(*) AS n FROM package_sales WHERE garageId = ?', 'g1');
  return Number(row?.n ?? 0);
}

async function pendingRequestCount(delegateId = 'd1', garageId = 'g1', packageId = 'pkg_30'): Promise<number> {
  const row = await firstRow(
    db,
    "SELECT COUNT(*) AS n FROM package_requests WHERE delegateId = ? AND garageId = ? AND packageId = ? AND status = 'pending'",
    delegateId, garageId, packageId
  );
  return Number(row?.n ?? 0);
}

async function requestStatus(id: string): Promise<string> {
  const row = await firstRow(db, 'SELECT status FROM package_requests WHERE id = ?', id);
  return String(row?.status ?? '');
}

// ─── F1: approve route must require an idempotency key ──────────────────

function createApproveHarness() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1] as any;
      if (method === 'get') routes.set(`GET ${path}`, handler);
      if (method === 'post') routes.set(`POST ${path}`, handler);
      return app;
    },
  });
  registerPackageRoutes(app as any);
  return {
    async postApprove(requestId: string, headers: Record<string, string> = {}) {
      const handler = routes.get('POST /api/admin/package-requests/:id/approve');
      if (!handler) throw new Error('approve route not registered');
      return handler({
        env: { DB: db },
        get: (key: string) => (key === 'user' ? { role: 'admin', uid: 'admin-1' } : undefined),
        req: {
          param: (key: string) => (key === 'id' ? requestId : undefined),
          header: (name: string) => headers[name.toLowerCase()],
        },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

describe('F1: POST /api/admin/package-requests/:id/approve requires idempotency key', () => {
  it('rejects with 400 when the idempotency-key header is missing', async () => {
    const created = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });
    expect(created.ok).toBe(true);
    const harness = createApproveHarness();
    const res = await harness.postApprove((created as { id: string }).id, {});
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('IDEMPOTENCY_KEY_REQUIRED');
    // No sale should have been recorded.
    expect(await saleCount()).toBe(0);
    expect(await requestStatus((created as { id: string }).id)).toBe('pending');
  });

  it('rejects with 400 when the idempotency key is malformed (too short)', async () => {
    const created = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });
    const harness = createApproveHarness();
    const res = await harness.postApprove((created as { id: string }).id, { 'idempotency-key': 'short' });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('INVALID_IDEMPOTENCY_KEY');
  });
});

// ─── F2: concurrent approves produce exactly one sale ───────────────────

describe('F2: approvePackageRequestDoor — concurrent approves are serialized', () => {
  it('two concurrent approves with different keys produce exactly ONE sale', async () => {
    const created = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });
    const requestId = (created as { id: string }).id;

    const [a, b] = await Promise.all([
      approvePackageRequestDoor(db, { requestId, actorUid: 'admin-a', idempotencyKey: 'key-a-1234567890' }),
      approvePackageRequestDoor(db, { requestId, actorUid: 'admin-b', idempotencyKey: 'key-b-1234567890' }),
    ]);

    const statuses = [a.status, b.status].sort();
    // Exactly one winner (ok), one loser (request-not-pending).
    expect(statuses).toEqual(['ok', 'request-not-pending']);
    expect(await saleCount()).toBe(1);
    expect(await requestStatus(requestId)).toBe('approved');
  });

  it('replaying the SAME idempotency key does not create a second sale', async () => {
    const created = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });
    const requestId = (created as { id: string }).id;
    const key = 'replay-key-1234567890';

    const first = await approvePackageRequestDoor(db, { requestId, actorUid: 'admin-1', idempotencyKey: key });
    const second = await approvePackageRequestDoor(db, { requestId, actorUid: 'admin-1', idempotencyKey: key });

    expect(first.status).toBe('ok');
    // Second call sees status already 'approved' → request-not-pending.
    expect(second.status).toBe('request-not-pending');
    expect(await saleCount()).toBe(1);
  });
});

// ─── F3: concurrent approve + reject ────────────────────────────────────

describe('F3: concurrent approve vs reject — exactly one finalizes', () => {
  it('approve and reject racing on the same request cannot both win', async () => {
    const created = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });
    const requestId = (created as { id: string }).id;

    const [approveOutcome, rejectOutcome] = await Promise.all([
      approvePackageRequestDoor(db, { requestId, actorUid: 'admin-1', idempotencyKey: 'approve-race-key' }),
      rejectPackageRequestDoor(db, { requestId, actorUid: 'admin-1', reason: 'no' }),
    ]);

    // The request must end in exactly one terminal state.
    const finalStatus = await requestStatus(requestId);
    const sales = await saleCount();

    if (finalStatus === 'approved') {
      expect(approveOutcome.status).toBe('ok');
      expect(rejectOutcome.status).toBe('request-not-pending');
      expect(sales).toBe(1);
    } else if (finalStatus === 'rejected') {
      expect(rejectOutcome.status).toBe('ok');
      expect(approveOutcome.status).toBe('request-not-pending');
      expect(sales).toBe(0);
    } else {
      throw new Error(`unexpected final status: ${finalStatus}`);
    }
  });
});

// ─── F4: concurrent activations stack days (no lost-update) ─────────────

describe('F4: activatePackageDoor — concurrent activations stack days', () => {
  it('two concurrent activations on the same garage produce TWO sales and stack days', async () => {
    const before = Date.now();
    const [a, b] = await Promise.all([
      activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'conc-a-1234567890' }),
      activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'conc-b-1234567890' }),
    ]);

    expect(a.status).toBe('ok');
    expect(b.status).toBe('ok');

    // Both sales recorded (no lost sale).
    expect(await saleCount()).toBe(2);

    // Garage must have ~60 days stacked, not 30. The CAS retry guarantees
    // the second activation re-read the moved base and stacked on top.
    const ends = await garageEndsAt();
    const minStacked = before + 59 * DAY_MS;
    expect(ends).toBeGreaterThanOrEqual(minStacked);
  });
});

// ─── F5: concurrent createPackageRequest ────────────────────────────────

describe('F5: createPackageRequestDoor — concurrent duplicate requests', () => {
  it('two concurrent identical requests produce exactly ONE pending row', async () => {
    const [a, b] = await Promise.all([
      createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' }),
      createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' }),
    ]);

    const outcomes = [a, b].map((o) => o.ok).sort();
    expect(outcomes).toEqual([false, true]);
    expect(await pendingRequestCount()).toBe(1);
  });
});

describe('package request ownership and pending uniqueness', () => {
  it('rejects a request for a garage created by another delegate', async () => {
    await insertDelegate(db, { id: 'd2', name: 'Delegate Two', status: 'active', updatedAt: 1 });
    await insertGarage(db, { id: 'g2', name: 'Garage Two', status: 'approved', createdByDelegateId: 'd2', createdAt: 1, updatedAt: 1 });

    const outcome = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g2', packageId: 'pkg_30' });

    expect(outcome).toEqual({ ok: false, error: 'GARAGE_NOT_FOUND' });
    expect(await firstRow(db, 'SELECT id FROM package_requests WHERE garageId = ?', 'g2')).toBeNull();
  });

  it('serializes concurrent pending requests for one garage across packages', async () => {
    await savePackageCatalogD1(db, [
      { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, availableToDelegates: true },
      { id: 'pkg_7', name: 'أسبوع', days: 7, priceEgp: 120, availableToDelegates: true },
    ]);

    const outcomes = await Promise.all([
      createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' }),
      createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_7' }),
    ]);

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)).toEqual({ ok: false, error: 'REQUEST_ALREADY_PENDING' });
    const row = await firstRow(db, "SELECT COUNT(*) AS n FROM package_requests WHERE garageId = ? AND status = 'pending'", 'g1');
    expect(Number(row?.n ?? 0)).toBe(1);
  });

  it('honors a pending request left by another delegate for the same garage', async () => {
    await insertDelegate(db, { id: 'd2', name: 'Delegate Two', status: 'active', updatedAt: 1 });
    await db.prepare(
      `INSERT INTO package_requests
        (id, delegateId, delegateName, garageId, garageName, packageId, packageName, days, priceEgp, status, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    ).bind('legacy-pending', 'd2', 'Delegate Two', 'g1', 'Garage One', 'pkg_30', 'شهر كامل', 30, 450, 1).run();

    const outcome = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });

    expect(outcome).toEqual({ ok: false, error: 'REQUEST_ALREADY_PENDING' });
  });
});

// ─── F6: bogus delegate id is not attributed ────────────────────────────

describe('F6: activatePackageDoor — bogus delegate id yields null attribution', () => {
  it('a valid-format but non-existent delegateId records a null delegateId', async () => {
    const outcome = await activatePackageDoor(db, {
      ...ACTOR, garageId: 'g1', packageId: 'pkg_30',
      delegateId: 'ghost-delegate-id', idempotencyKey: 'ghost-key-1234567890',
    });
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;

    // The sale row has null delegateId — the audit trail never names a
    // delegate who does not exist.
    const sale = await firstRow(db, 'SELECT delegateId FROM package_sales WHERE garageId = ?', 'g1');
    expect(sale?.delegateId).toBeNull();

    // The ghost delegate's balance (if it existed) is untouched — no row.
    const ghost = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', 'ghost-delegate-id');
    expect(ghost).toBeNull();
  });

  it('a real delegate is recorded as the sale\'s delegate (no per-sale commission)', async () => {
    await insertGarage(db, { id: 'g-no-delegate', name: 'Garage No Delegate', status: 'active', createdAt: 1, updatedAt: 1 });
    const outcome = await activatePackageDoor(db, {
      ...ACTOR, garageId: 'g-no-delegate', packageId: 'pkg_30',
      delegateId: 'd1', idempotencyKey: 'real-delegate-key',
    });
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;

    const sale = await firstRow(db, 'SELECT delegateId FROM package_sales WHERE garageId = ?', 'g-no-delegate');
    expect(String(sale?.delegateId)).toBe('d1');

    // Per-sale commission is retired — the delegate's unsettled balance
    // only ever grows through the spending-bonus reward engine.
    const delegate = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(delegate?.totalRechargedAmount ?? 0)).toBe(0);
  });
});

// ─── F7: approve whose activation fails reverts to pending ──────────────

describe('F7: approvePackageRequestDoor — activation failure reverts status', () => {
  it('reverts the request to pending when the package was retired after the request was created', async () => {
    const created = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });
    const requestId = (created as { id: string }).id;

    // Retire the package from the catalog after the request was created.
    await savePackageCatalogD1(db, []);

    const outcome = await approvePackageRequestDoor(db, {
      requestId, actorUid: 'admin-1', idempotencyKey: 'retired-pkg-key',
    });
    // Activation reports the package is gone.
    expect(outcome.status).toBe('not-found');

    // The request is NOT stranded as "approved with no sale" — it reverts
    // to pending so the admin can re-create the package and retry.
    expect(await requestStatus(requestId)).toBe('pending');
    expect(await saleCount()).toBe(0);
  });

  it('reverts the request to pending when the garage was deleted after the request was created', async () => {
    const created = await createPackageRequestDoor(db, { delegateId: 'd1', garageId: 'g1', packageId: 'pkg_30' });
    const requestId = (created as { id: string }).id;

    await db.prepare("UPDATE garages SET isDeleting = 1 WHERE id = ?").bind('g1').run();

    const outcome = await approvePackageRequestDoor(db, {
      requestId, actorUid: 'admin-1', idempotencyKey: 'deleted-garage-key',
    });
    expect(outcome.status).toBe('not-found');
    expect(await requestStatus(requestId)).toBe('pending');
    expect(await saleCount()).toBe(0);
  });
});

// ─── F9: composite cursor — same-millisecond rows not skipped ───────────

/** Insert a sale row with a controlled createdAt and id (for cursor tests). */
async function insertSale(db: TestD1, id: string, createdAt: number, garageId = 'g1', delegateId: string | null = null): Promise<void> {
  await db.prepare(
    `INSERT INTO package_sales (id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, garageId, delegateId, 'pkg_30', 'p', 30, 450, createdAt).run();
}

describe('F9: composite cursor — same-millisecond rows are not skipped', () => {
  it('listPackageSalesD1 returns every same-ms row across pages (no skip)', async () => {
    // Three sales in the SAME millisecond, with descending ids so the
    // ORDER BY createdAt DESC, id DESC ordering is deterministic.
    const ts = 1_700_000_000_000;
    await insertSale(db, 'sale_c', ts);
    await insertSale(db, 'sale_b', ts);
    await insertSale(db, 'sale_a', ts);

    const page1 = await listPackageSalesD1(db, 2, null);
    expect(page1.sales.length).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    // Page 1 returns the two highest ids (DESC).
    expect(page1.sales[0].id).toBe('sale_c');
    expect(page1.sales[1].id).toBe('sale_b');

    const cursor = decodePackageSalesCursor(page1.nextCursor);
    expect(cursor).not.toBeNull();
    const page2 = await listPackageSalesD1(db, 2, cursor);
    // The third same-ms row is NOT skipped — the old `createdAt < ?` cursor
    // would have dropped it here because createdAt equals the cursor.
    expect(page2.sales.length).toBe(1);
    expect(page2.sales[0].id).toBe('sale_a');
    expect(page2.hasMore).toBe(false);
  });

  it('listGaragePackageSalesD1 keeps the composite guard scoped to the garage', async () => {
    const ts = 1_700_000_000_000;
    // Two same-ms sales for g1, one same-ms sale for a different garage.
    await insertSale(db, 'g1_b', ts, 'g1');
    await insertSale(db, 'g1_a', ts, 'g1');
    await insertSale(db, 'g2_a', ts, 'g2');

    const page1 = await listGaragePackageSalesD1(db, 'g1', 1, null);
    expect(page1.sales.length).toBe(1);
    expect(page1.sales[0].id).toBe('g1_b');
    expect(page1.hasMore).toBe(true);

    const cursor = decodePackageSalesCursor(page1.nextCursor);
    const page2 = await listGaragePackageSalesD1(db, 'g1', 1, cursor);
    expect(page2.sales.length).toBe(1);
    // Crucially returns g1's second sale, NOT g2's (the composite guard
    // stayed scoped to garageId — the SQL-precedence bug would have leaked).
    expect(page2.sales[0].id).toBe('g1_a');
  });

  it('listDelegatePackageSalesD1 keeps the composite guard scoped to the delegate', async () => {
    const ts = 1_700_000_000_000;
    await insertSale(db, 'd1_b', ts, 'g1', 'd1');
    await insertSale(db, 'd1_a', ts, 'g1', 'd1');
    await insertSale(db, 'd2_a', ts, 'g1', 'd2');

    const page1 = await listDelegatePackageSalesD1(db, 'd1', 1, null);
    expect(page1.sales[0].id).toBe('d1_b');
    const cursor = decodePackageSalesCursor(page1.nextCursor);
    const page2 = await listDelegatePackageSalesD1(db, 'd1', 1, cursor);
    expect(page2.sales[0].id).toBe('d1_a');
  });

  it('delegate sales route now returns hasMore + nextCursor (was unpaginated)', async () => {
    // The delegate sales route previously hardcoded limit 20 and returned
    // only { sales }. It now exposes hasMore + nextCursor for paging.
    await insertSale(db, 'd1_a', 1_700_000_000_000, 'g1', 'd1');
    const getHarness = createGetHarness('delegate', 'device-uid-1', 'd1');
    const res = await getHarness.get('/api/delegates/package-sales');
    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
    expect(Array.isArray(res.data.sales)).toBe(true);
    expect(typeof res.data.hasMore).toBe('boolean');
    expect('nextCursor' in res.data).toBe(true);
  });
});

// Minimal GET harness for the package routes (the approve harness only does POST).
function createGetHarness(role: string, uid: string, entityId?: string) {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1] as any;
      if (method === 'get') routes.set(path, handler);
      if (method === 'post') routes.set(path, handler);
      return app;
    },
  });
  registerPackageRoutes(app as any);
  return {
    async get(path: string, query: Record<string, string> = {}) {
      const handler = routes.get(path);
      if (!handler) throw new Error(`no route: ${path}`);
      return handler({
        env: { DB: db },
        // Production shape: `uid` is the device bootstrap identity and is DIFFERENT
        // from the entity doc id, which lives in `entityId` (session index).
        get: (key: string) => (key === 'user' ? { role, uid, garageId: role === 'garage' ? (entityId ?? uid) : null, entityId: entityId ?? uid } : undefined),
        req: { query: (key: string) => query[key] },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}

// ─── F10: malformed inputs return 400, not an uncaught 500 ──────────────

describe('F10: POST /api/admin/activate-package — malformed inputs → 400', () => {
  it('returns 400 INVALID_DELEGATE_ID for a delegateId with spaces (not a 500)', async () => {
    const harness = createPostHarness();
    const res = await harness.postActivate({
      garageId: 'g1', packageId: 'pkg_30',
      delegateId: 'bad id with spaces', idempotencyKey: 'valid-key-1234567890',
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('INVALID_DELEGATE_ID');
    expect(await saleCount()).toBe(0);
  });

  it('returns 400 INVALID_IDEMPOTENCY_KEY for a too-short key (not a 500)', async () => {
    const harness = createPostHarness();
    const res = await harness.postActivate({
      garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'short',
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('INVALID_IDEMPOTENCY_KEY');
  });
});

/** POST harness for /api/admin/activate-package. */
function createPostHarness() {
  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1] as any;
      if (method === 'post') routes.set(path, handler);
      if (method === 'get') routes.set(path, handler);
      return app;
    },
  });
  registerPackageRoutes(app as any);
  return {
    async postActivate(body: Record<string, unknown>, headers: Record<string, string> = {}) {
      const handler = routes.get('/api/admin/activate-package');
      if (!handler) throw new Error('activate route not registered');
      return handler({
        env: { DB: db },
        get: (key: string) => (key === 'user' ? { role: 'admin', uid: 'admin-1' } : undefined),
        req: {
          json: async () => body,
          header: (name: string) => headers[name.toLowerCase()],
        },
        json: (data: any, status?: number) => ({ data, status: status || 200 }),
      });
    },
  };
}
