/**
 * Admin events-retention routes — the events money-note ledger is part of
 * the books (owner decision D5), so these endpoints observe and export but
 * never delete. Pins:
 *   - /retention returns the true size + age window of the ledger
 *   - /export pages oldest-first with resumable cursors and no row loss
 *   - both are admin-only (garage role gets 403)
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertDomainEventD1 } from '../db/repos/events';
import { api } from '../api';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };
const adminGet = (path: string) => api.fetch(new Request(`http://localhost${path}`, {
  headers: { Authorization: 'Bearer valid-admin-token' }
}), workerEnv);
const garageGet = (path: string) => api.fetch(new Request(`http://localhost${path}`, {
  headers: { Authorization: 'Bearer valid-garage-token-g1' }
}), workerEnv);

async function seedEvents(db: NonNullable<D1BackendTestState['db']>) {
  await insertDomainEventD1(db, {
    garageId: 'g1', aggregateType: 'subscriber', aggregateId: 's1',
    eventType: 'subscriber_created', actorUid: 'admin-1', actorRole: 'admin',
    payload: { plateNumber: 'أ ب ج 123' }
  });
  await insertDomainEventD1(db, {
    garageId: 'g1', aggregateType: 'garage', aggregateId: 'g1',
    eventType: 'package_activated', actorUid: 'admin-1', actorRole: 'admin',
    payload: { packageId: 'p-30', packageName: 'شهري', days: 30, priceEgp: 450, packageEndsAt: 1767225600000 }
  });
  await insertDomainEventD1(db, {
    garageId: 'g2', aggregateType: 'delegate', aggregateId: 'd1',
    eventType: 'delegate_settled', actorUid: 'admin-1', actorRole: 'admin',
    payload: { delegateId: 'd1', settlementId: 'st1', previousRechargedAmount: 0, settledAt: '2026-12-01T00:00:00.000Z' }
  });

  // Re-stamp the wall-clock timestamps the writer used so the page order is
  // deterministic for the pagination assertions.
  const rows = (await db.prepare('SELECT id FROM events ORDER BY rowid ASC').bind().all()).results || [];
  const stamps = [1_000, 2_000, 3_000];
  for (let i = 0; i < rows.length; i++) {
    await db.prepare('UPDATE events SET createdAt = ?, occurredAt = ? WHERE id = ?')
      .bind(stamps[i], new Date(stamps[i]).toISOString(), String(rows[i].id))
      .run();
  }
}

describe('admin events retention + export (money-note ledger, read-only)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('retention reports the true size and age window', async () => {
    const db = createTestD1();
    await seedEvents(db);
    d1State.db = db;
    const body = await (await adminGet('/api/admin/events/retention')).json();
    expect(body).toMatchObject({
      success: true,
      data: { total: 3, oldestOccurredAt: '1970-01-01T00:00:01.000Z', newestOccurredAt: '1970-01-01T00:00:03.000Z' }
    });
  });

  it('retention on an empty ledger reports zero with a null window', async () => {
    d1State.db = createTestD1();
    const body = await (await adminGet('/api/admin/events/retention')).json();
    expect(body).toMatchObject({ success: true, data: { total: 0, oldestOccurredAt: null, newestOccurredAt: null } });
  });

  it('export pages oldest-first with resumable cursors and no row loss', async () => {
    const db = createTestD1();
    await seedEvents(db);
    d1State.db = db;

    const page1 = await (await adminGet('/api/admin/events/export?limit=2')).json();
    expect(page1.success).toBe(true);
    expect(page1.data.rows).toHaveLength(2);
    expect(page1.data.hasMore).toBe(true);
    expect(page1.data.nextCursor).toBeTruthy();
    expect(page1.data.rows.map((r: any) => r.createdAt)).toEqual([1_000, 2_000]);

    const page2 = await (await adminGet(`/api/admin/events/export?limit=2&cursor=${page1.data.nextCursor}`)).json();
    expect(page2.data.rows).toHaveLength(1);
    expect(page2.data.hasMore).toBe(false);
    expect(page2.data.nextCursor).toBeNull();
    expect(page2.data.rows[0].createdAt).toBe(3_000);

    const seen = [...page1.data.rows, ...page2.data.rows].map((r: any) => r.id);
    expect(new Set(seen).size).toBe(3);

    const full = page1.data.rows.concat(page2.data.rows) as any[];
    expect(full[0].payload).toMatchObject({ plateNumber: 'أ ب ج 123' });
    expect(full[2].payload).toMatchObject({ settlementId: 'st1' });
  });

  it('export on an empty ledger returns an empty page', async () => {
    d1State.db = createTestD1();
    const body = await (await adminGet('/api/admin/events/export')).json();
    expect(body).toMatchObject({ success: true, data: { rows: [], hasMore: false, nextCursor: null } });
  });

  it('refuses non-admin roles with 403', async () => {
    const db = createTestD1();
    await seedEvents(db);
    d1State.db = db;
    for (const path of ['/api/admin/events/retention', '/api/admin/events/export']) {
      const res = await garageGet(path);
      expect(res.status).toBe(403);
    }
  });
});
