import { beforeEach, describe, expect, it, vi } from 'vitest';


vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c: any, next: () => any) => next()),
}));

import { registerGarageList } from './list';
import { createTestD1 } from '../db/testD1';
import { normalizeArabicNameKey } from '../garageIdentity';

const handler = (() => {
  const capturedHandlers: any[] = [];
  registerGarageList({ get: (_path: string, ...handlers: any[]) => capturedHandlers.push(...handlers) } as any);
  return capturedHandlers[capturedHandlers.length - 1];
})();

function makeContext(role: 'admin' | 'delegate', db: any, query: Record<string, string> = {}) {
  const waitUntil = vi.fn();
  const c: any = {
    env: { DB: db },
    get: (key: string) => (key === 'user' ? { role, uid: 'u-1', entityId: role === 'delegate' ? 'd-1' : undefined } : undefined),
    req: { query: (name: string) => query[name] },
    json: (body: any, status?: number) => ({ body, status: status || 200 }),
    executionCtx: { waitUntil },
  };
  return { c, waitUntil };
}

type SeedRow = {
  id: string;
  name: string;
  nameKey?: string | null;
  phone?: string | null;
  status: string;
  createdAt: number;
  createdByDelegateId?: string | null;
};

async function seedGarage(db: any, row: SeedRow) {
  await db.prepare(
    'INSERT INTO garages (id, name, nameKey, phone, status, carsInside, createdByDelegateId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)'
  ).bind(row.id, row.name, row.nameKey ?? null, row.phone ?? null, row.status, row.createdByDelegateId ?? null, row.createdAt, row.createdAt).run();
}

const t = (iso: string) => new Date(iso).getTime();

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/garages — server-side admin search (Phase 3)', () => {
  it('runs a nameKey prefix search for a name query, excluding pending garages', async () => {
    const db = createTestD1();
    await seedGarage(db, { id: 'g-1', name: 'جراح العبة 11', nameKey: 'جراح العبه 11', status: 'approved', createdAt: t('2026-12-01T10:00:00Z') });
    await seedGarage(db, { id: 'g-2', name: 'جراح آخر', nameKey: 'جراح آخر', status: 'approved', createdAt: t('2026-12-02T10:00:00Z') });
    await seedGarage(db, { id: 'g-pending', name: 'جراح معلق', nameKey: 'جراح معلق', status: 'pending', createdAt: t('2026-12-05T10:00:00Z') });

    const { c } = makeContext('admin', db, { q: 'جراح' });
    const res = await handler(c);

    // Pending excluded, newest first.
    expect(res.body.garages.map((g: any) => g.id)).toEqual(['g-2', 'g-1']);
    expect(res.body.hasMore).toBe(false);
    expect(res.body.nextCursor).toBeNull();
  });

  it('runs a phone prefix search for a digits-only query', async () => {
    const db = createTestD1();
    await seedGarage(db, { id: 'g-2', name: 'x', phone: '01001234567', status: 'approved', createdAt: t('2026-12-02T10:00:00Z') });
    // A garage whose nameKey starts with the same digits must NOT match —
    // the digits-only query is routed to the phone field exclusively.
    await seedGarage(db, { id: 'g-decoy', name: 'y', nameKey: '0100نص', status: 'approved', createdAt: t('2026-12-03T10:00:00Z') });

    const { c } = makeContext('admin', db, { q: '0100' });
    const res = await handler(c);
    expect(res.body.garages.map((g: any) => g.id)).toEqual(['g-2']);
  });

  it('falls through to the paginated page for short queries (pending garages included)', async () => {
    const db = createTestD1();
    await seedGarage(db, { id: 'g-1', name: 'جراح العبة 11', nameKey: 'جراح العبه 11', status: 'approved', createdAt: t('2026-12-01T10:00:00Z') });
    await seedGarage(db, { id: 'g-pending', name: 'جراح معلق', nameKey: 'جراح معلق', status: 'pending', createdAt: t('2026-12-05T10:00:00Z') });

    const { c } = makeContext('admin', db, { q: 'ج' });
    const res = await handler(c);

    // The search door filters pending garages out; the page door does not —
    // seeing the pending row here proves the short query fell through.
    expect(res.body.garages.map((g: any) => g.id)).toContain('g-pending');
    expect(res.body.garages.map((g: any) => g.id)).toContain('g-1');
  });

  it('falls through to the paginated page for delegates (search is an admin surface)', async () => {
    const db = createTestD1();
    await seedGarage(db, { id: 'g-mine', name: 'جراح العبة', nameKey: 'جراح العبه', status: 'pending', createdAt: t('2026-12-05T10:00:00Z'), createdByDelegateId: 'd-1' });
    await seedGarage(db, { id: 'g-other', name: 'جراح آخر', nameKey: 'جراح آخر', status: 'approved', createdAt: t('2026-12-02T10:00:00Z'), createdByDelegateId: 'd-other' });

    const { c } = makeContext('delegate', db, { q: 'جراح العبة' });
    const res = await handler(c);

    expect(res.body.garages.map((g: any) => g.id)).toEqual(['g-mine']);
  });

  it('batches legacy name-key repairs for a garage page', async () => {
    const db = createTestD1();
    await seedGarage(db, { id: 'g-1', name: 'جراج أحمد', nameKey: null, status: 'approved', createdAt: t('2026-12-01T10:00:00Z') });
    await seedGarage(db, { id: 'g-2', name: 'جراج محمد', nameKey: null, status: 'approved', createdAt: t('2026-12-02T10:00:00Z') });
    await seedGarage(db, { id: 'g-3', name: 'جراج علي', nameKey: normalizeArabicNameKey('جراج علي'), status: 'approved', createdAt: t('2026-12-03T10:00:00Z') });
    const batches: unknown[][] = [];
    const originalBatch = db.batch.bind(db);
    (db as any).batch = async (statements: unknown[]) => {
      batches.push(statements);
      return originalBatch(statements as any);
    };

    const { c } = makeContext('admin', db);
    const res = await handler(c);

    expect(res.status).toBe(200);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(2);
    const rows = await db.prepare('SELECT id, nameKey FROM garages ORDER BY id').all();
    expect(rows.results?.map((row: any) => row.nameKey)).toEqual([
      normalizeArabicNameKey('جراج أحمد'),
      normalizeArabicNameKey('جراج محمد'),
      normalizeArabicNameKey('جراج علي')
    ]);
  });

  it('finds legacy garages by normalized name through a bounded fallback', async () => {
    const db = createTestD1();
    await seedGarage(db, { id: 'g-legacy', name: 'جراج أحمد', nameKey: null, status: 'approved', createdAt: t('2026-12-01T10:00:00Z') });
    const queries: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      queries.push(sql);
      return originalPrepare(sql);
    };

    const { c } = makeContext('admin', db, { q: 'جراج احمد' });
    const res = await handler(c);

    expect(res.body.garages.map((g: any) => g.id)).toEqual(['g-legacy']);
    expect(queries.some((sql) => /nameKey IS NULL OR nameKey = ''/.test(sql) && /LIMIT/.test(sql))).toBe(true);
  });
});
