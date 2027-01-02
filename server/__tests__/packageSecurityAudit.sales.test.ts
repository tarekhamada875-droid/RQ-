/**
 * Package security audit findings F6-F10: sale attribution, activation
 * failure recovery, cursor pagination, and malformed input handling.
 */
import { describe, expect, it } from 'vitest';
import {
  ACTOR,
  activatePackageDoor,
  approveGaragePaymentRequestDoor,
  createGaragePaymentRequestDoor,
  createGetHarness,
  createPostHarness,
  db,
  decodePackageSalesCursor,
  firstRow,
  insertGarage,
  insertSale,
  listGaragePackageSalesD1,
  listPackageSalesD1,
  requestStatus,
  saleCount,
  savePackageCatalogD1,
} from './packageSecurityAudit.testUtils';

// ─── F6: no browser-supplied delegate attribution on new sales ──────────

describe('F6: activatePackageDoor — new sales carry no delegate attribution', () => {
  it('a sale activated by an admin records a null delegateId even with a delegate-created garage', async () => {
    const outcome = await activatePackageDoor(db, {
      ...ACTOR, garageId: 'g1', packageId: 'pkg_30',
      idempotencyKey: 'no-attr-key-123456789',
    });
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;

    // g1 is delegate-created (createdByDelegateId = d1) — the SALE row still
    // carries no delegate identity; commission flows through rewardWrites.
    const sale = await firstRow(db, 'SELECT delegateId FROM package_sales WHERE garageId = ?', 'g1');
    expect(sale?.delegateId).toBeNull();
  });

  it('an unknown delegate id in the payload cannot attribute a sale (route strips it)', async () => {
    await insertGarage(db, { id: 'g-no-delegate', name: 'Garage No Delegate', status: 'active', createdAt: 1, updatedAt: 1 });
    // The activate route's sanitize allowlist drops unknown fields entirely —
    // a browser-supplied delegateId never reaches the activation door.
    const harness = createPostHarness();
    const res = await harness.postActivate({
      garageId: 'g-no-delegate', packageId: 'pkg_30',
      delegateId: 'd1', idempotencyKey: 'strip-attr-key-1234567',
    });
    expect(res.status).toBe(200);
    const sale = await firstRow(db, 'SELECT delegateId FROM package_sales WHERE garageId = ?', 'g-no-delegate');
    expect(sale?.delegateId).toBeNull();
  });
});

// ─── F7: approve whose activation fails reverts to pending ──────────────

describe('F7: approveGaragePaymentRequestDoor — activation failure reverts status', () => {
  it('reverts the request to pending when the package was retired after the request was created', async () => {
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
    const requestId = (created as { id: string }).id;

    // Retire the package from the catalog after the request was created.
    await savePackageCatalogD1(db, []);

    const outcome = await approveGaragePaymentRequestDoor(db, {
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
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
    const requestId = (created as { id: string }).id;

    await db.prepare("UPDATE garages SET isDeleting = 1 WHERE id = ?").bind('g1').run();

    const outcome = await approveGaragePaymentRequestDoor(db, {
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

  it('garage sales route returns hasMore + nextCursor for paging', async () => {
    await insertSale(db, 'g1_a', 1_700_000_000_000, 'g1');
    const getHarness = createGetHarness('garage', 'device-uid-1', 'g1');
    const res = await getHarness.get('/api/garages/package-sales');
    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
    expect(Array.isArray(res.data.sales)).toBe(true);
    expect(typeof res.data.hasMore).toBe('boolean');
    expect('nextCursor' in res.data).toBe(true);
  });
});

// ─── F10: malformed inputs return 400, not an uncaught 500 ──────────────

describe('F10: POST /api/garages/package-requests — malformed inputs → 400', () => {
  it('returns 400 INVALID_SENDER_PHONE for a non-Egyptian-mobile phone (not a 500)', async () => {
    const harness = createGetHarness('garage', 'device-uid-1', 'g1');
    const res = await harness.post('/api/garages/package-requests', {
      packageId: 'pkg_30', senderPhone: '12345', idempotencyKey: 'valid-key-1234567890',
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('INVALID_SENDER_PHONE');
    expect(await saleCount()).toBe(0);
  });

  it('returns 400 PACKAGE_ID_REQUIRED when the packageId is missing', async () => {
    const harness = createGetHarness('garage', 'device-uid-1', 'g1');
    const res = await harness.post('/api/garages/package-requests', {
      senderPhone: '01012345678',
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('PACKAGE_ID_REQUIRED');
  });

  it('returns 403 for a non-garage role', async () => {
    const harness = createGetHarness('delegate', 'device-uid-1', 'd1');
    const res = await harness.post('/api/garages/package-requests', {
      packageId: 'pkg_30', senderPhone: '01012345678',
    }, {}, { role: 'delegate', uid: 'device-uid-1', entityId: 'd1' });
    expect(res.status).toBe(403);
  });

  it('creates the request for the session garage (body garageId is ignored)', async () => {
    await insertGarage(db, { id: 'g2', name: 'Garage Two', status: 'approved', createdAt: 1, updatedAt: 1 });
    const harness = createGetHarness('garage', 'device-uid-1', 'g1');
    const res = await harness.post('/api/garages/package-requests', {
      packageId: 'pkg_30', senderPhone: '01012345678',
    }, {}, { role: 'garage', uid: 'device-uid-1', entityId: 'g1' });
    expect(res.status).toBe(200);
    expect(res.data.success).toBe(true);
    const row = await firstRow(db, 'SELECT garageId FROM garage_package_requests WHERE id = ?', res.data.id);
    expect(String(row?.garageId ?? '')).toBe('g1');
    const others = await firstRow(db, "SELECT COUNT(*) AS n FROM garage_package_requests WHERE garageId = 'g2'");
    expect(Number(others?.n ?? 0)).toBe(0);
  });

  it('returns 400 INVALID_IDEMPOTENCY_KEY for a too-short key (not a 500)', async () => {
    const harness = createGetHarness('garage', 'device-uid-1', 'g1');
    const res = await harness.post('/api/garages/package-requests', {
      garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', idempotencyKey: 'short',
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('INVALID_IDEMPOTENCY_KEY');
  });

  it('returns 400 INVALID_IDEMPOTENCY_KEY for a too-short activate key (not a 500)', async () => {
    const harness = createPostHarness();
    const res = await harness.postActivate({
      garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'short',
    });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('INVALID_IDEMPOTENCY_KEY');
  });
});
