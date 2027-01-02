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
 *   F5  — concurrent garage payment requests produce exactly ONE pending row
 *   F6  — no browser-supplied delegate attribution on new sales
 *   F7  — approve whose activation fails reverts the request to pending
 *   F8  — COALESCE commission accumulator (NULL + N = NULL was erasing payouts)
 *   F9  — composite cursor: same-millisecond rows are not skipped at page bounds
 *   F10 — malformed senderPhone / idempotencyKey → 400, not an uncaught 500
 */
import { describe, expect, it } from 'vitest';
import {
  ACTOR,
  DAY_MS,
  activatePackageDoor,
  approveGaragePaymentRequestDoor,
  createApproveHarness,
  createGaragePaymentRequestDoor,
  db,
  firstRow,
  garageEndsAt,
  insertGarage,
  pendingRequestCount,
  rejectGaragePaymentRequestDoor,
  requestStatus,
  saleCount,
  savePackageCatalogD1,
} from './packageSecurityAudit.testUtils';

// ─── F1: approve route must require an idempotency key ──────────────────

describe('F1: POST /api/admin/package-requests/:id/approve requires idempotency key', () => {
  it('rejects with 400 when the idempotency-key header is missing', async () => {
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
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
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
    const harness = createApproveHarness();
    const res = await harness.postApprove((created as { id: string }).id, { 'idempotency-key': 'short' });
    expect(res.status).toBe(400);
    expect(res.data.error).toBe('INVALID_IDEMPOTENCY_KEY');
  });
});

// ─── F2: concurrent approves produce exactly one sale ───────────────────

describe('F2: approveGaragePaymentRequestDoor — concurrent approves are serialized', () => {
  it('two concurrent approves with different keys produce exactly ONE sale', async () => {
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
    const requestId = (created as { id: string }).id;

    const [a, b] = await Promise.all([
      approveGaragePaymentRequestDoor(db, { requestId, actorUid: 'admin-a', idempotencyKey: 'key-a-1234567890' }),
      approveGaragePaymentRequestDoor(db, { requestId, actorUid: 'admin-b', idempotencyKey: 'key-b-1234567890' }),
    ]);

    const statuses = [a.status, b.status].sort();
    // Exactly one winner (ok), one loser (request-not-pending).
    expect(statuses).toEqual(['ok', 'request-not-pending']);
    expect(await saleCount()).toBe(1);
    expect(await requestStatus(requestId)).toBe('approved');
  });

  it('replaying the SAME idempotency key does not create a second sale', async () => {
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
    const requestId = (created as { id: string }).id;
    const key = 'replay-key-1234567890';

    const first = await approveGaragePaymentRequestDoor(db, { requestId, actorUid: 'admin-1', idempotencyKey: key });
    const second = await approveGaragePaymentRequestDoor(db, { requestId, actorUid: 'admin-1', idempotencyKey: key });

    expect(first.status).toBe('ok');
    // Second call sees status already 'approved' → request-not-pending.
    expect(second.status).toBe('request-not-pending');
    expect(await saleCount()).toBe(1);
  });
});

// ─── F3: concurrent approve + reject ────────────────────────────────────

describe('F3: concurrent approve vs reject — exactly one finalizes', () => {
  it('approve and reject racing on the same request cannot both win', async () => {
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
    const requestId = (created as { id: string }).id;

    const [approveOutcome, rejectOutcome] = await Promise.all([
      approveGaragePaymentRequestDoor(db, { requestId, actorUid: 'admin-1', idempotencyKey: 'approve-race-key' }),
      rejectGaragePaymentRequestDoor(db, { requestId, actorUid: 'admin-1', reason: 'no' }),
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

  it('records NO delegate attribution on new sale rows', async () => {
    const outcome = await activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'no-attr-123456789' });
    expect(outcome.status).toBe('ok');
    const row = await firstRow(db, 'SELECT delegateId FROM package_sales WHERE garageId = ?', 'g1');
    expect(row?.delegateId).toBeNull();
  });
});

// ─── F5: concurrent createGaragePaymentRequestDoor ──────────────────────

describe('F5: createGaragePaymentRequestDoor — concurrent duplicate requests', () => {
  it('two concurrent identical requests produce exactly ONE pending row', async () => {
    const [a, b] = await Promise.all([
      createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' }),
      createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' }),
    ]);

    const outcomes = [a, b].map((o) => o.ok).sort();
    expect(outcomes).toEqual([false, true]);
    expect(await pendingRequestCount()).toBe(1);
  });
});

describe('garage payment request intake and pending uniqueness', () => {
  it('rejects a request for an unknown garage', async () => {
    const outcome = await createGaragePaymentRequestDoor(db, { garageId: 'ghost', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'ghost' });
    expect(outcome).toEqual({ ok: false, error: 'GARAGE_NOT_FOUND' });
  });

  it('rejects a request for a garage that is not approved yet', async () => {
    await insertGarage(db, { id: 'g-pending', name: 'Pending Garage', status: 'pending', createdAt: 1, updatedAt: 1 });
    const outcome = await createGaragePaymentRequestDoor(db, { garageId: 'g-pending', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g-pending' });
    expect(outcome).toEqual({ ok: false, error: 'GARAGE_NOT_APPROVED' });
    expect(await firstRow(db, 'SELECT id FROM garage_package_requests WHERE garageId = ?', 'g-pending')).toBeNull();
  });

  it('rejects a request for a package outside the catalog', async () => {
    const outcome = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_ghost', senderPhone: '01012345678', actorUid: 'g1' });
    expect(outcome).toEqual({ ok: false, error: 'PACKAGE_NOT_FOUND' });
  });

  it('serializes concurrent pending requests for one garage across packages', async () => {
    await savePackageCatalogD1(db, [
      { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450 },
      { id: 'pkg_7', name: 'أسبوع', days: 7, priceEgp: 120 },
    ]);

    const outcomes = await Promise.all([
      createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' }),
      createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_7', senderPhone: '01012345678', actorUid: 'g1' }),
    ]);

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)).toEqual({ ok: false, error: 'REQUEST_ALREADY_PENDING' });
    const row = await firstRow(db, "SELECT COUNT(*) AS n FROM garage_package_requests WHERE garageId = ? AND status = 'pending'", 'g1');
    expect(Number(row?.n ?? 0)).toBe(1);
  });

  it('returns the same request id when a retried intent replays its idempotency key', async () => {
    const key = 'retry-key-1234567890';
    const first = await createGaragePaymentRequestDoor(db, {
      garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', idempotencyKey: key, actorUid: 'g1',
      requestFingerprint: 'fp-1',
    });
    expect(first.ok).toBe(true);

    // Same key + same fingerprint (a client retry after a lost response).
    const retry = await createGaragePaymentRequestDoor(db, {
      garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', idempotencyKey: key, actorUid: 'g1',
      requestFingerprint: 'fp-1',
    });
    expect(retry.ok).toBe(true);
    expect((retry as { id: string }).id).toBe((first as { id: string }).id);
    expect(await pendingRequestCount()).toBe(1);
  });

  it('rejects a reused key whose fingerprint differs (different payload)', async () => {
    const key = 'reuse-key-1234567890';
    const first = await createGaragePaymentRequestDoor(db, {
      garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', idempotencyKey: key, actorUid: 'g1',
      requestFingerprint: 'fp-1',
    });
    expect(first.ok).toBe(true);

    const second = await createGaragePaymentRequestDoor(db, {
      garageId: 'g1', packageId: 'pkg_30', senderPhone: '01098765432', idempotencyKey: key, actorUid: 'g1',
      requestFingerprint: 'fp-2',
    });
    expect(second).toEqual({ ok: false, error: 'IDEMPOTENCY_KEY_REUSE' });
  });

  it('stores the sender phone on the request row', async () => {
    const created = await createGaragePaymentRequestDoor(db, { garageId: 'g1', packageId: 'pkg_30', senderPhone: '01012345678', actorUid: 'g1' });
    expect(created.ok).toBe(true);
    const row = await firstRow(db, 'SELECT senderPhone FROM garage_package_requests WHERE id = ?', (created as { id: string }).id);
    expect(String(row?.senderPhone ?? '')).toBe('01012345678');
  });
});
