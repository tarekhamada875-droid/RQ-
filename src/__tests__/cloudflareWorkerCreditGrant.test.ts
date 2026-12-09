/**
 * BILL-06/07 manual prepaid credit grants and payment reporting (D1-only).
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback in
 * creditGrantRoutes was deleted, so the suite arms TestD1 and asserts the
 * audit trail through D1 instead of MockFirestore records.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { insertGarage, getGarageDoc } from '../../server/db/repos/garages';
import { insertLedgerEntry } from '../../server/db/repos/creditLedger';
import { upsertSystemConfigFields } from '../../server/db/repos/systemConfig';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() { return mockDb; }, adminAuth: mockAdminAuth, firebaseConfig: {}, initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { api } from '../../server/api';
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api, d1State);

const garageId = 'bill06-credit-garage';
const endpoint = `http://localhost/api/garages/${garageId}/credit-grants`;
const adminHeaders = { Authorization: 'Bearer valid-admin-token' };
const grantBody = { amount: 100, paymentAmountEgp: 100, paymentConfirmed: true, reason: 'Verified prepaid credit payment', idempotencyKey: 'bill06-grant-001' };
const qualifyingGrantBody = { amount: 500, paymentAmountEgp: 500, paymentConfirmed: true, reason: 'Verified qualifying prepaid credit payment', idempotencyKey: 'bill06-grant-qualifying' };

async function seedD1Garage(db: NonNullable<D1BackendTestState['db']>, fields: Record<string, unknown> = {}) {
  await db.prepare('DELETE FROM garages WHERE id = ?').bind(garageId).run();
  await insertGarage(db, { id: garageId, name: 'Prepaid test', billingModel: 'prepaid_credits', credits: null });
  const assignable: Record<string, unknown> = { credits: 14, ...fields };
  const columns = Object.keys(assignable);
  await db.prepare(
    `UPDATE garages SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`
  ).bind(...columns.map((column) => assignable[column] ?? null), garageId).run();
}

async function countRows(db: NonNullable<D1BackendTestState['db']>, sql: string, ...params: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...params).first() as any;
  return Number(row?.n ?? 0);
}

describe('BILL-06/07 manual prepaid credit grants and payment reporting', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('requires external-payment confirmation and Admin authorization before any writes', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const unconfirmed = await api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ ...grantBody, paymentConfirmed: false }) }));
    expect(unconfirmed.status).toBe(400);
    const denied = await api.fetch(new Request(endpoint, { method: 'POST', headers: { Authorization: `Bearer valid-garage-token-${garageId}` }, body: JSON.stringify(grantBody) }));
    expect(denied.status).toBe(403);
    expect(Number((await getGarageDoc(db, garageId))?.credits)).toBe(14);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(0);
  });

  it('grants exactly the confirmed EGP amount as credits and records a private audit ledger plus a monetary event', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const response = await api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify(grantBody) }));
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({ garageId, amount: 100, paymentAmountEgp: 100, balance: 114 });
    const garage = await getGarageDoc(db, garageId);
    expect(Number(garage?.credits)).toBe(114);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(1);
    const ledgerRow = await db.prepare('SELECT * FROM credit_ledger LIMIT 1').first() as any;
    expect(ledgerRow).toMatchObject({ kind: 'paid_grant', amount: 100, paymentAmountEgp: 100, balanceBefore: 14, balanceAfter: 114, actorUid: 'admin-uid', actorRole: 'admin', reason: 'Verified prepaid credit payment', source: 'admin_entered_grant', paymentConfirmed: 1 });
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'prepaid_credit_grant_paid'")).toBe(1);
    const eventRow = await db.prepare("SELECT payloadJson FROM events WHERE eventType = 'prepaid_credit_grant_paid'").first() as any;
    expect(JSON.parse(eventRow.payloadJson)).toMatchObject({ amount: 100, creditAmount: 100, creditLedgerEntryId: body.data.entryId });
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM activity_logs WHERE actionType = 'credit_grant'")).toBe(1);
  });

  it('keeps a valid grant, referral award, audit records, and retry idempotency together', async () => {
    const db = createTestD1();
    const referrerGarageId = 'bill06-referrer';
    await seedD1Garage(db, { referredByGarageId: referrerGarageId });
    await insertGarage(db, { id: referrerGarageId, name: 'Referrer', billingModel: 'prepaid_credits', credits: 3 });
    d1State.db = db;
    const postGrant = () => api.fetch(new Request(endpoint, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(qualifyingGrantBody)
    }));

    const firstResponse = await postGrant();
    const firstBody = await firstResponse.json() as any;
    expect(firstResponse.status).toBe(200);
    expect(firstBody.data).toMatchObject({
      balance: 514,
      referralAward: { garageId: referrerGarageId, amount: 10 }
    });
    expect(Number((await getGarageDoc(db, garageId))?.credits)).toBe(514);
    expect(Number((await getGarageDoc(db, referrerGarageId))?.credits)).toBe(13);

    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(2);
    const ledgerKinds = await db.prepare('SELECT kind FROM credit_ledger ORDER BY kind').all() as any;
    expect(ledgerKinds.results.map((row: any) => row.kind).sort()).toEqual(['paid_grant', 'referral_award']);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'prepaid_credit_grant_paid'")).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM activity_logs')).toBe(2);
    const marker = await db.prepare('SELECT * FROM credit_referral_awards WHERE id = ?').bind(garageId).first() as any;
    expect(marker).toMatchObject({
      referredGarageId: garageId,
      referrerGarageId,
      amount: 10,
      status: 'awarded'
    });

    const retryResponse = await postGrant();
    expect(retryResponse.status).toBe(200);
    expect(await retryResponse.json()).toEqual(firstBody);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(2);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'prepaid_credit_grant_paid'")).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM activity_logs')).toBe(2);
  });

  it('applies the configured creditRate when granting credits (rate=2 → 2x credits)', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    await upsertSystemConfigFields(db, { creditRate: 2 });
    d1State.db = db;
    // Send 100 EGP. Server should derive credits = round(100 × 2) = 200.
    const response = await api.fetch(new Request(endpoint, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        amount: 100,            // legacy field, ignored by server
        paymentAmountEgp: 100,  // authoritative input
        paymentConfirmed: true,
        reason: 'Verified prepaid credit payment',
        idempotencyKey: 'bill07-rate-2x'
      })
    }));
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    // Server grants 200 credits (100 EGP × rate 2), balance = 14 + 200 = 214
    expect(body.data).toMatchObject({ garageId, amount: 200, paymentAmountEgp: 100, balance: 214 });
    const garage = await getGarageDoc(db, garageId);
    expect(Number(garage?.credits)).toBe(214);
    // totalAdminRevenue tracks EGP, not credits
    expect(Number(garage?.totalAdminRevenue)).toBe(100);
    // Ledger entry records both: amount (credits) = 200, paymentAmountEgp = 100
    const ledgerRow = await db.prepare('SELECT * FROM credit_ledger LIMIT 1').first() as any;
    expect(ledgerRow).toMatchObject({ kind: 'paid_grant', amount: 200, paymentAmountEgp: 100, balanceBefore: 14, balanceAfter: 214 });
    // Event records both EGP and credit amount (they differ when rate ≠ 1)
    const eventRow = await db.prepare("SELECT payloadJson FROM events WHERE eventType = 'prepaid_credit_grant_paid'").first() as any;
    expect(JSON.parse(eventRow.payloadJson)).toMatchObject({ amount: 100, creditAmount: 200 });
  });

  it('uses default rate of 1 when system_config has no creditRate field (backward compat)', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    // No system_config row — server should default creditRate to 1
    const response = await api.fetch(new Request(endpoint, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        amount: 100,
        paymentAmountEgp: 100,
        paymentConfirmed: true,
        reason: 'Verified prepaid credit payment',
        idempotencyKey: 'bill07-default-rate'
      })
    }));
    const body = await response.json() as any;
    expect(response.status).toBe(200);
    // 100 EGP × rate 1 = 100 credits. Balance = 14 + 100 = 114.
    expect(body.data).toMatchObject({ amount: 100, paymentAmountEgp: 100, balance: 114 });
    expect(Number((await getGarageDoc(db, garageId))?.credits)).toBe(114);
  });

  it('awards 10 referral credits once on the first paid grant and keeps a distinct auditable record', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { referredByGarageId: 'bill06-referrer' });
    await insertGarage(db, { id: 'bill06-referrer', name: 'Referrer', billingModel: 'prepaid_credits', credits: 3 });
    d1State.db = db;
    const first = await api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify(qualifyingGrantBody) }));
    expect(first.status).toBe(200);
    expect(Number((await getGarageDoc(db, 'bill06-referrer'))?.credits)).toBe(13);
    const referralRow = await db.prepare("SELECT * FROM credit_ledger WHERE garageId = 'bill06-referrer' AND kind = 'referral_award'").first() as any;
    expect(referralRow).toMatchObject({ kind: 'referral_award', amount: 10, source: 'first_paid_grant_referral', referredGarageId: garageId, idempotencyKey: 'first_paid_grant:bill06-credit-garage' });
    expect(await db.prepare('SELECT * FROM credit_referral_awards WHERE id = ?').bind(garageId).first() as any).toMatchObject({ referredGarageId: garageId, referrerGarageId: 'bill06-referrer', amount: 10 });
    // A second qualifying-grant-sized call uses a fresh idempotency key but the qualifying marker is already set,
    // so no second referral award fires. The grant itself succeeds.
    const second = await api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ ...qualifyingGrantBody, amount: 50, paymentAmountEgp: 50, idempotencyKey: 'bill06-grant-002' }) }));
    expect(second.status).toBe(200);
    expect(Number((await getGarageDoc(db, 'bill06-referrer'))?.credits)).toBe(13);
  });

  it('records a deferred legacy-referrer outcome without enabling that garage', async () => {
    const db = createTestD1();
    await seedD1Garage(db, { referredByGarageId: 'legacy-referrer' });
    await insertGarage(db, { id: 'legacy-referrer', name: 'Legacy referrer', billingModel: 'subscription' });
    d1State.db = db;
    const response = await api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify(qualifyingGrantBody) }));
    expect(response.status).toBe(200);
    expect(await db.prepare('SELECT * FROM credit_referral_awards WHERE id = ?').bind(garageId).first() as any).toMatchObject({ status: 'referrer_not_prepaid', amount: 0 });
    const referrer = await getGarageDoc(db, 'legacy-referrer');
    expect(referrer).toMatchObject({ billingModel: 'subscription' });
    expect(referrer?.credits ?? null).toBeNull();
  });

  it('replays idempotently and rejects a reused key with a different request', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const post = (body: any) => api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify(body) }));
    expect((await post(grantBody)).status).toBe(200);
    expect((await post(grantBody)).status).toBe(200);
    expect(Number((await getGarageDoc(db, garageId))?.credits)).toBe(114);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM credit_ledger')).toBe(1);
    expect(await countRows(db, "SELECT COUNT(*) AS n FROM events WHERE eventType = 'prepaid_credit_grant_paid'")).toBe(1);
    expect((await post({ ...grantBody, amount: 101 })).status).toBe(409);
  });

  it('does not activate or migrate a legacy garage as a side effect of a grant', async () => {
    const db = createTestD1();
    await insertGarage(db, { id: garageId, name: 'Legacy', billingModel: 'subscription' });
    d1State.db = db;
    const response = await api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify(grantBody) }));
    expect(response.status).toBe(409);
    const garage = await getGarageDoc(db, garageId);
    expect(garage).toMatchObject({ billingModel: 'subscription' });
    expect(garage?.credits ?? null).toBeNull();
  });

  it('rejects invalid paymentAmountEgp values (server derives credits from EGP, ignores legacy amount field)', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    d1State.db = db;
    const post = (body: any) => api.fetch(new Request(endpoint, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ ...grantBody, ...body }) }));
    // Legacy `amount` field is now ignored by the server (credits are derived from paymentAmountEgp × creditRate).
    // Sending amount: 1.5 or amount: 0 with a valid paymentAmountEgp no longer fails — the grant succeeds.
    // The new validation surface is paymentAmountEgp itself:
    expect((await post({ paymentAmountEgp: undefined })).status).toBe(400); // missing
    expect((await post({ paymentAmountEgp: 1.5 })).status).toBe(400);      // not an integer
    expect((await post({ paymentAmountEgp: 0 })).status).toBe(400);         // below min (50)
    expect((await post({ paymentAmountEgp: 49 })).status).toBe(400);        // below min (50)
    expect((await post({ paymentAmountEgp: 2001 })).status).toBe(400);      // above max (2000)
    // Sanity: a valid 100 EGP grant still succeeds (the success case is covered in detail above).
    expect((await post({ paymentAmountEgp: 100, idempotencyKey: 'bill07-valid-100' })).status).toBe(200);
  });

  it('keeps the payment amount in Admin history only, never exposing it to the garage user', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    await insertLedgerEntry(db, {
      id: 'a', garageId, garageName: 'Prepaid test', kind: 'paid_grant', amount: 100,
      balanceBefore: 0, balanceAfter: 100, actorUid: 'admin-uid', actorRole: 'admin',
      reason: 'test', occurredAt: '2026-10-17T00:00:00.000Z', idempotencyKey: 'privacy-a',
      source: 'admin_entered_grant', paymentConfirmed: true, paymentAmountEgp: 100,
      referredGarageId: null, createdAt: Date.now(), extra: { entryId: 'a' }
    });
    d1State.db = db;
    const admin = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-ledger`, { headers: adminHeaders }));
    expect(admin.status).toBe(200);
    expect((await admin.json() as any).data[0].paymentAmountEgp).toBe(100);
    const owner = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-ledger`, { headers: { Authorization: `Bearer valid-garage-token-${garageId}` } }));
    expect(owner.status).toBe(200);
    const ownerBody = await owner.json() as any;
    expect(JSON.stringify(ownerBody)).not.toContain('paymentAmountEgp');
    const other = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-ledger`, { headers: { Authorization: 'Bearer valid-garage-token-other-garage' } }));
    expect(other.status).toBe(403);
  });

  it('filters the ledger by kind when ?kind= is passed (perf audit F5, 2026-11-17)', async () => {
    const db = createTestD1();
    await seedD1Garage(db);
    // The recharge-history screen only renders paid_grant rows; the other
    // kinds used to cross the wire and be discarded client-side (24KB pages).
    const seedRow = (id: string, kind: string, amount: number, occurredAt: string) => insertLedgerEntry(db, {
      id, garageId, garageName: 'Prepaid test', kind, amount,
      balanceBefore: 0, balanceAfter: amount, actorUid: 'admin-uid', actorRole: 'admin',
      reason: 'test', occurredAt, idempotencyKey: `kind-${id}`,
      source: 'admin_entered_grant', paymentConfirmed: kind === 'paid_grant',
      referredGarageId: null, createdAt: Date.now(), extra: { entryId: id }
    });
    await seedRow('k1', 'paid_grant', 100, '2026-10-17T00:00:00.000Z');
    await seedRow('k2', 'regular_entry_debit', 10, '2026-10-17T01:00:00.000Z');
    await seedRow('k3', 'paid_grant', 50, '2026-10-17T02:00:00.000Z');
    d1State.db = db;

    const res = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-ledger?kind=paid_grant`, { headers: adminHeaders }));
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data.map((row: any) => row.entryId)).toEqual(['k3', 'k1']); // newest first, only paid_grants

    // Unknown kinds are rejected (validation surface, not a free text filter).
    const bad = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-ledger?kind=nonsense`, { headers: adminHeaders }));
    expect(bad.status).toBe(400);

    // Without the param the response still carries every kind (back-compat).
    const unfiltered = await api.fetch(new Request(`http://localhost/api/garages/${garageId}/credit-ledger`, { headers: adminHeaders }));
    expect(((await unfiltered.json() as any).data) as any[]).toHaveLength(3);
  });
});
