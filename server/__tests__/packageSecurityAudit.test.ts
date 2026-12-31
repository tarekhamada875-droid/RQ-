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
import { describe, expect, it } from 'vitest';
import {
  ACTOR,
  DAY_MS,
  activatePackageDoor,
  approvePackageRequestDoor,
  createApproveHarness,
  createPackageRequestDoor,
  db,
  firstRow,
  garageEndsAt,
  insertDelegate,
  insertGarage,
  pendingRequestCount,
  rejectPackageRequestDoor,
  requestStatus,
  saleCount,
  savePackageCatalogD1,
} from './packageSecurityAudit.testUtils';

// ─── F1: approve route must require an idempotency key ──────────────────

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
