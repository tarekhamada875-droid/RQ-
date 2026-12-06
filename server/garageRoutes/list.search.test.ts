import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Phase 3 (owner connected-audit plan): server-side admin search wiring test.
// GET /api/garages?q= switches into search mode for admins — ONE single-field
// prefix range query (phone for digits-only input, nameKey otherwise; both
// covered by automatic single-field indexes), pending garages excluded,
// newest first, capped. Delegates and short queries fall through to the
// normal paginated page.

function makeFakeCollection() {
  const queries: { field: string; op: string; value: any }[] = [];
  const docsByField: Record<string, any[]> = {};
  const paginatedBuilder: any = {
    where: () => paginatedBuilder,
    orderBy: () => paginatedBuilder,
    startAfter: () => paginatedBuilder,
    limit: () => paginatedBuilder,
    get: async () => ({ docs: [] }),
  };
  const collection: any = {
    where: (field: string, op: string, value: any) => {
      queries.push({ field, op, value });
      const builder: any = {
        where: (f: string, o: string, v: any) => {
          queries.push({ field: f, op: o, value: v });
          return builder;
        },
        limit: () => builder,
        get: async () => ({
          docs: (docsByField[field] || []).map((data) => ({ id: data.id, data: () => data })),
        }),
      };
      return builder;
    },
    orderBy: () => paginatedBuilder,
    doc: (id: string) => ({ id, set: vi.fn(async () => undefined) }),
  };
  return { collection, queries, docsByField };
}

const fakeCollection = makeFakeCollection();

vi.mock('../firebaseAdmin', () => ({
  adminDb: {
    collection: () => fakeCollection.collection,
  },
}));

vi.mock('../sessionInfrastructure', () => ({
  requireWorkerAuth: vi.fn((_c: any, next: () => any) => next()),
}));

vi.mock('../workerMaintenance', () => ({
  isUsableMaintainedSummary: vi.fn(() => false),
  maintainedGarageSummaryRef: vi.fn(() => ({ get: async () => ({ exists: false, data: () => ({}) }) })),
  readMaintainedCount: vi.fn(() => 0),
}));

import { registerGarageList } from './list';

const capturedHandlers: any[] = [];
const fakeApp = { get: (_path: string, ...handlers: any[]) => capturedHandlers.push(...handlers) };
registerGarageList(fakeApp as any);
const handler = capturedHandlers[capturedHandlers.length - 1];

function makeContext(role: 'admin' | 'delegate', query: Record<string, string> = {}) {
  const waitUntil = vi.fn();
  const c: any = {
    get: (key: string) => (key === 'user' ? { role, uid: 'u-1', entityId: role === 'delegate' ? 'd-1' : undefined } : undefined),
    req: { query: (name: string) => query[name] },
    json: (body: any, status?: number) => ({ body, status }),
    executionCtx: { waitUntil },
  };
  return { c, waitUntil };
}

const searchQueries = () => fakeCollection.queries.filter((q) => q.field === 'nameKey' || q.field === 'phone');

beforeEach(() => {
  fakeCollection.queries.length = 0;
  fakeCollection.docsByField.nameKey = [];
  fakeCollection.docsByField.phone = [];
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/garages — server-side admin search (Phase 3)', () => {
  it('runs a nameKey prefix range query for a name search, excluding pending garages', async () => {
    fakeCollection.docsByField.nameKey = [
      { id: 'g-1', name: 'جراح العبئة 11', nameKey: 'جراح العبئة 11', status: 'approved', createdAt: '2026-12-01T10:00:00Z' },
      { id: 'g-2', name: 'جراح آخر', nameKey: 'جراح آخر', status: 'approved', createdAt: '2026-12-02T10:00:00Z' },
      { id: 'g-pending', name: 'جراح معلق', nameKey: 'جراح معلق', status: 'pending', createdAt: '2026-12-05T10:00:00Z' },
    ];

    const { c } = makeContext('admin', { q: 'جراح' });
    const res = await handler(c);

    const qs = searchQueries();
    expect(qs).toHaveLength(2); // >= lower bound + <= upper bound on nameKey
    expect(qs[0]).toMatchObject({ field: 'nameKey', op: '>=', value: 'جراح' });
    expect(String(qs[1].value).endsWith('\uf8ff')).toBe(true);

    // Pending excluded, newest first.
    expect(res.body.garages.map((g: any) => g.id)).toEqual(['g-2', 'g-1']);
    expect(res.body.hasMore).toBe(false);
    expect(res.body.nextCursor).toBeNull();
  });

  it('runs a phone prefix range query for a digits-only search', async () => {
    fakeCollection.docsByField.phone = [
      { id: 'g-2', name: 'x', phone: '01001234567', status: 'approved', createdAt: '2026-12-02T10:00:00Z' },
    ];
    const { c } = makeContext('admin', { q: '0100' });
    const res = await handler(c);
    expect(searchQueries().some((q) => q.field === 'phone' && q.op === '>=')).toBe(true);
    expect(searchQueries().some((q) => q.field === 'nameKey')).toBe(false);
    expect(res.body.garages.map((g: any) => g.id)).toEqual(['g-2']);
  });

  it('falls through to the paginated page for short queries (no search queries fired)', async () => {
    const { c } = makeContext('admin', { q: 'ج' });
    await handler(c);
    expect(searchQueries().length).toBe(0);
  });

  it('falls through to the paginated page for delegates (search is an admin surface)', async () => {
    const { c } = makeContext('delegate', { q: 'جراح العبئة' });
    await handler(c);
    expect(searchQueries().length).toBe(0);
  });
});
