import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestD1, type TestD1 } from './db/testD1';
import { insertGarage } from './db/repos/garages';
import { insertDelegate } from './db/repos/delegates';
import { upsertSystemConfigFields } from './db/repos/systemConfig';

// Per-garage pricing (owner decision 2026-11-18): approving a delegate credit
// request must convert the collected EGP with THIS garage's price — the same
// selection + rounding as /api/garages/:id/credit-grants (override wins,
// global system_config rate falls back, corrupt rates fail closed). The old
// approval behavior granted request.amount credits 1:1 and recorded revenue
// that contradicted pinned prices.
// Firebase erasure PR 2 batch 8: D1 is the only backend, so these tests
// drive the real D1 approval door and assert on the D1 state it writes.

vi.mock('./sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c, next) => next()),
  sessionIndexPath: () => '',
}));

import { registerCreditRequestRoutes } from './creditRequestRoutes';

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
});

interface HarnessOptions {
  garageOverride?: number;
  globalRate?: number;
  referrerGarage?: boolean;
  requestAmount?: number;
}

async function createHarness(options: HarnessOptions = {}) {
  await insertGarage(db, { id: 'garage-1', name: 'جراج الاختبار', billingModel: 'prepaid_credits' });
  const garageUpdates: string[] = [];
  const garageBinds: unknown[] = [];
  garageUpdates.push('credits = ?', 'totalAdminRevenue = ?', 'createdByDelegateId = ?');
  garageBinds.push(0, 0, 'delegate-1');
  if (options.garageOverride !== undefined) {
    garageUpdates.push('creditRateOverride = ?');
    garageBinds.push(options.garageOverride);
  }
  if (options.referrerGarage) {
    garageUpdates.push('referredByGarageId = ?');
    garageBinds.push('ref-garage');
  }
  await db.prepare(`UPDATE garages SET ${garageUpdates.join(', ')} WHERE id = ?`).bind(...garageBinds, 'garage-1').run();

  await insertDelegate(db, {
    id: 'delegate-1',
    name: 'المندوب الأول',
    phone: '01000000001',
    status: null,
    totalCommissionEarned: 0,
    totalRechargedAmount: 0,
    createdAt: new Date('2026-11-01T10:00:00.000Z').getTime()
  });

  if (options.referrerGarage) {
    await insertGarage(db, { id: 'ref-garage', name: 'الجراج المُحيل', billingModel: 'prepaid_credits' });
    await db.prepare('UPDATE garages SET credits = ? WHERE id = ?').bind(5, 'ref-garage').run();
  }

  if (options.globalRate !== undefined && options.globalRate !== null) {
    await upsertSystemConfigFields(db, { creditRate: options.globalRate });
  }

  await db.prepare(
    `INSERT INTO credit_requests (id, garageId, garageName, delegateId, delegateName, amount, status, createdAt)
     VALUES ('req-1', 'garage-1', 'جراج الاختبار', 'delegate-1', 'المندوب الأول', ?, 'pending', ?)`
  ).bind(options.requestAmount ?? 100, Date.now()).run();

  const routes = new Map<string, (context: any) => Promise<any>>();
  const app: any = new Proxy({}, {
    get: (_target, method: string | symbol) => (path: string, ...handlers: unknown[]) => {
      const handler = handlers[handlers.length - 1];
      if (typeof handler === 'function') routes.set(`${String(method).toUpperCase()} ${path}`, handler as (context: any) => Promise<any>);
      return app;
    }
  });
  registerCreditRequestRoutes(app);

  const approve = routes.get('POST /api/admin/credit-requests/:id/approve')!;
  const list = routes.get('GET /api/admin/credit-requests')!;

  const adminContext = (overrides: Partial<{ requestId: string; query: (name: string) => string }> = {}) => ({
    env: { DB: db },
    get: (key: string) => key === 'user' ? { role: 'admin', uid: 'admin-1', displayName: 'Admin' } : undefined,
    req: {
      param: () => overrides.requestId || 'req-1',
      query: overrides.query || (() => ''),
      json: async () => ({}),
      header: () => undefined,
    },
    json: (responseBody: unknown, status = 200) => ({ body: responseBody, status }),
  });

  return { approve, list, adminContext, db };
}

const garageRow = async (database: TestD1, id: string) =>
  (await database.prepare('SELECT * FROM garages WHERE id = ?').bind(id).first()) as Record<string, any>;

describe('per-garage price applied to credit-request approval (owner decision 2026-11-18)', () => {
  it('converts the collected EGP with the garage creditRateOverride — override wins', async () => {
    const { approve, adminContext, db: database } = await createHarness({ garageOverride: 2, globalRate: 1 });
    const response = await approve(adminContext());

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, creditsGranted: 200, paymentAmountEgp: 100 });

    // Ledger records the real conversion: credits granted + EGP collected.
    const ledgerRow = (await database.prepare('SELECT * FROM credit_ledger WHERE garageId = ?').bind('garage-1').first()) as Record<string, any>;
    expect(ledgerRow).toBeTruthy();
    expect(Number(ledgerRow.amount)).toBe(200);
    expect(Number(ledgerRow.paymentAmountEgp)).toBe(100);

    // Revenue records the EGP collected, not the derived credits.
    const garage = await garageRow(database, 'garage-1');
    expect(Number(garage.totalAdminRevenue)).toBe(100);
    expect(Number(garage.credits)).toBe(200);
  });

  it('falls back to the global system_config rate when the garage has no override', async () => {
    const { approve, adminContext } = await createHarness({ globalRate: 1.33 });
    const response = await approve(adminContext());

    expect(response.status).toBe(200);
    expect(response.body.creditsGranted).toBe(133); // round(100 × 1.33)
  });

  it('fails closed on a corrupt override instead of granting with a broken rate', async () => {
    const { approve, adminContext, db: database } = await createHarness({ garageOverride: 0 });
    const response = await approve(adminContext());

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ success: false, error: 'INVALID_CREDIT_RATE_CONFIG' });
    const garage = await garageRow(database, 'garage-1');
    expect(Number(garage.credits)).toBe(0);
    expect(Number(garage.totalAdminRevenue)).toBe(0);
    const ledgerRows = await database.prepare('SELECT id FROM credit_ledger WHERE garageId = ?').bind('garage-1').all();
    expect(ledgerRows.results || []).toHaveLength(0);
  });

  it('still fires the delegate commission on the EGP collected (≥500), even when credits derived are higher', async () => {
    const { approve, adminContext, db: database } = await createHarness({ garageOverride: 2, globalRate: 1, requestAmount: 500 });
    const response = await approve(adminContext());

    expect(response.status).toBe(200);
    expect(response.body.creditsGranted).toBe(1000); // 500 EGP × 2 credits/EGP
    expect(response.body).toMatchObject({ commissionGranted: true, commissionAmount: 100 });

    const delegate = (await database.prepare('SELECT * FROM delegates WHERE id = ?').bind('delegate-1').first()) as Record<string, any>;
    expect(Number(delegate.totalCommissionEarned)).toBe(100);
    expect(Number(delegate.totalRechargedAmount)).toBe(100);
    const commissionEvents = await database.prepare(
      "SELECT id FROM events WHERE eventType = 'commission_earned' AND aggregateId = ?"
    ).bind('delegate-1').all();
    expect((commissionEvents.results || []).length).toBeGreaterThanOrEqual(1);
  });
});

describe('pending credit-request list credits preview', () => {
  it('attaches a per-request credits preview using each garage\'s price', async () => {
    const { list, adminContext, db: database } = await createHarness({ garageOverride: 2, globalRate: 1.33 });
    // garage-2 has no row at all → its request falls back to the global rate.
    // Seeded strictly earlier so the createdAt DESC queue is deterministic.
    await database.prepare(
      `INSERT INTO credit_requests (id, garageId, garageName, delegateId, delegateName, amount, status, createdAt)
       VALUES ('req-2', 'garage-2', 'جراج آخر', 'delegate-1', 'المندوب الأول', 100, 'pending', ?)`
    ).bind(Date.now() - 60_000).run();

    const response = await list(adminContext({
      query: (name: string) => (name === 'status' ? 'pending' : ''),
    }));

    expect(response.status).toBe(200);
    const requests = response.body.requests as Array<{ id: string; creditsPreview?: number }>;
    // garage-1 has override 2 → 100 EGP → 200 credits
    expect(requests[0]).toMatchObject({ id: 'req-1', creditsPreview: 200 });
    // garage-2 is missing from the DB → falls back to the global 1.33
    expect(requests[1]).toMatchObject({ id: 'req-2', creditsPreview: 133 });
  });
});

describe('referral reward fires on the approval path too (same trigger as direct grants)', () => {
  it('pays the referrer 10 credits + writes the marker on the first ≥500 EGP approval', async () => {
    const { approve, adminContext, db: database } = await createHarness({
      garageOverride: 2,
      globalRate: 1,
      referrerGarage: true,
      requestAmount: 500,
    });
    const response = await approve(adminContext());

    expect(response.status).toBe(200);
    expect(response.body.referralAward).toMatchObject({ garageId: 'ref-garage', amount: 10 });

    // Referrer balance updated + referral ledger entry + referrer activity log.
    const referrer = await garageRow(database, 'ref-garage');
    expect(Number(referrer.credits)).toBe(15);
    const referralLedger = (await database.prepare(
      "SELECT * FROM credit_ledger WHERE garageId = ? AND source = 'first_paid_grant_referral'"
    ).bind('ref-garage').first()) as Record<string, any>;
    expect(referralLedger).toBeTruthy();
    expect(Number(referralLedger.amount)).toBe(10);
    expect(referralLedger.referredGarageId).toBe('garage-1');
    const referralActivity = await database.prepare(
      "SELECT id FROM activity_logs WHERE garageId = ? AND actionType = 'credit_referral_award'"
    ).bind('ref-garage').all();
    expect((referralActivity.results || []).length).toBe(1);

    // The one-time marker records the award (idempotency across both paths).
    const marker = (await database.prepare('SELECT * FROM credit_referral_awards WHERE id = ?').bind('garage-1').first()) as Record<string, any>;
    expect(marker).toBeTruthy();
    expect(marker).toMatchObject({ status: 'awarded', referrerGarageId: 'ref-garage' });
    expect(Number(marker.amount)).toBe(10);

    // Same history stamps as the direct-grant path.
    const garage = await garageRow(database, 'garage-1');
    expect(garage.firstPaidCreditGrantAt).toBeTruthy();
    expect(garage.firstQualifyingGrantAt).toBeTruthy();
    // Revenue is cent-rounded, records the EGP collected (not derived credits).
    expect(Number(garage.totalAdminRevenue)).toBe(500);
  });

  it('does not reward or mark when the approval is below the qualifying threshold', async () => {
    const { approve, adminContext, db: database } = await createHarness({
      garageOverride: 2,
      globalRate: 1,
      referrerGarage: true,
    });
    const response = await approve(adminContext());

    expect(response.status).toBe(200);
    expect(response.body.referralAward).toBeNull();
    const markers = await database.prepare('SELECT id FROM credit_referral_awards').all();
    expect(markers.results || []).toHaveLength(0);
    const referralActivity = await database.prepare(
      "SELECT id FROM activity_logs WHERE actionType = 'credit_referral_award'"
    ).all();
    expect(referralActivity.results || []).toHaveLength(0);
  });
});
