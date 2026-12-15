/**
 * Deep-audit security tests for the offline-package flow (no payment
 * gateway): the server is the sole writer of package state and records
 * revenue = priceEgp for every activation, so concurrency and integrity
 * bugs here directly cost money or fabricate commission. Each test pins
 * one finding from the audit:
 *
 *   F1 — approve route requires an idempotency key (replay → double sale)
 *   F2 — concurrent approves produce exactly ONE sale
 *   F3 — concurrent approve + reject produce exactly ONE final state
 *   F4 — concurrent activations stack days (no lost-update on packageEndsAt)
 *   F5 — concurrent package requests produce exactly ONE pending row
 *   F6 — a bogus delegate id records no commission
 *   F7 — approve whose activation fails reverts the request to pending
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
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'approved', createdAt: 1, updatedAt: 1 });
  await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, delegateCommissionEgp: 50, availableToDelegates: true },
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

// ─── F6: bogus delegate id records no commission ────────────────────────

describe('F6: activatePackageDoor — bogus delegate id yields no commission', () => {
  it('a valid-format but non-existent delegateId records commission 0 and null delegateId', async () => {
    const outcome = await activatePackageDoor(db, {
      ...ACTOR, garageId: 'g1', packageId: 'pkg_30',
      delegateId: 'ghost-delegate-id', idempotencyKey: 'ghost-key-1234567890',
    });
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;

    // The result reports zero commission.
    expect(Number((outcome.resultData as any).commissionEgp)).toBe(0);

    // The sale row has null delegateId and 0 commission.
    const sale = await firstRow(db, 'SELECT delegateId, commissionEgp FROM package_sales WHERE garageId = ?', 'g1');
    expect(sale?.delegateId).toBeNull();
    expect(Number(sale?.commissionEgp ?? 0)).toBe(0);

    // The ghost delegate's balance (if it existed) is untouched — no row.
    const ghost = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', 'ghost-delegate-id');
    expect(ghost).toBeNull();
  });

  it('a real delegate earns the catalog commission', async () => {
    const outcome = await activatePackageDoor(db, {
      ...ACTOR, garageId: 'g1', packageId: 'pkg_30',
      delegateId: 'd1', idempotencyKey: 'real-delegate-key',
    });
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(Number((outcome.resultData as any).commissionEgp)).toBe(50);

    const sale = await firstRow(db, 'SELECT delegateId, commissionEgp FROM package_sales WHERE garageId = ?', 'g1');
    expect(String(sale?.delegateId)).toBe('d1');
    expect(Number(sale?.commissionEgp ?? 0)).toBe(50);

    const delegate = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(delegate?.totalRechargedAmount ?? 0)).toBe(50);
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
