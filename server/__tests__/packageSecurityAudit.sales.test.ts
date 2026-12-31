/**
 * Package security audit findings F6-F10: delegate attribution, activation
 * failure recovery, cursor pagination, and malformed input handling.
 */
import { describe, expect, it } from 'vitest';
import {
  ACTOR,
  activatePackageDoor,
  approvePackageRequestDoor,
  createGetHarness,
  createPackageRequestDoor,
  createPostHarness,
  db,
  decodePackageSalesCursor,
  firstRow,
  insertGarage,
  insertSale,
  listDelegatePackageSalesD1,
  listGaragePackageSalesD1,
  listPackageSalesD1,
  requestStatus,
  saleCount,
  savePackageCatalogD1,
} from './packageSecurityAudit.testUtils';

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
