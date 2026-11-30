import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Audit regression (2026-11-21): idempotency_records and deactivated
// session_index documents were written forever — the database grows without
// bound. runGrowthCleanupOncePerDay deletes expired idempotency records,
 // past-TTL activity_logs, and long-dead session index entries, self-gated to
// a once-a-day Cairo window (the cron fires every minute), with hard page
// bounds and a never-touch-live-sessions guarantee.
//
// D4 (2026-11-30) capacity contract: the whole run shares one delete budget
// so a backlog can never eat the production write quota, three more families
// are drained (activity_logs backstop, legacy outside vehicle shells, retired
// diary events — never money events), and any shortfall is loudly visible
// (CAP REACHED warning + per-family flags).

vi.mock('./firebaseAdmin', () => {
  const calls: any = { queries: [], batches: [] };
  const makeSnap = (docs: any[]) => ({
    empty: docs.length === 0,
    docs: docs.map((d: any) => ({ id: d.id, data: () => d.data, ref: { path: `x/${d.id}` } }))
  });
  const adminDb = {
    collection: vi.fn((path: string) => {
      const query: any = {
        where: vi.fn(() => query),
        limit: vi.fn(() => query),
        get: vi.fn(async () => {
          calls.queries.push(path);
          if (calls.failGets?.[path]) throw new Error(`FIRESTORE_QUERY_FAILED:400 (${path})`);
          const family = path === 'idempotency_records'
            ? (calls.idempotencyPages?.shift() || [])
            : path === 'activity_logs'
              ? (calls.activityPages?.shift() || [])
              : (calls.sessionPages?.shift() || []);
          return makeSnap(family);
        })
      };
      return query;
    }),
    collectionGroup: vi.fn((path: string) => {
      const query: any = {
        filter: null as any,
        where: vi.fn((_field: string, _op: string, value: any) => {
          query.filter = value;
          return query;
        }),
        limit: vi.fn(() => query),
        get: vi.fn(async () => {
          calls.queries.push(`${path}:${query.filter ?? ''}`);
          const pages = path === 'vehicles'
            ? (calls.outsideVehiclePages?.shift() || [])
            : query.filter === 'vehicle_entered'
              ? (calls.diaryEnteredPages?.shift() || [])
              : (calls.diaryExitedPages?.shift() || []);
          return makeSnap(pages);
        })
      };
      return query;
    }),
    batch: vi.fn(() => {
      const batch = {
        deletes: [] as string[],
        delete: vi.fn((ref: any) => batch.deletes.push(ref.path)),
        commit: vi.fn(async () => { calls.batches.push(batch.deletes.slice()); })
      };
      return batch;
    }),
    doc: vi.fn((path: string) => ({ path })),
    __calls: calls
  };
  return { adminDb };
});
vi.mock('./projections', () => ({
  getCairoDateKey: vi.fn(() => '2026-11-21')
}));

import { runGrowthCleanupOncePerDay } from './growthCleanup';
import { adminDb } from './firebaseAdmin';

const calls = (adminDb as any).__calls;

function atCairo(hour: number, minute: number): Date {
  // The helper formats with Africa/Cairo; construct a UTC time that maps to
  // the requested Cairo wall clock in winter (UTC+2).
  return new Date(Date.UTC(2026, 0, 15, hour - 2, minute, 0));
}

function fullPage(prefix: string): any[] {
  return Array.from({ length: 450 }, (_, index) => ({ id: `${prefix}-${index}`, data: {} }));
}

describe('growthCleanup — once-a-day record deletion (audit 2026-11-21)', () => {
  beforeEach(() => {
    calls.queries.length = 0;
    calls.batches.length = 0;
    calls.idempotencyPages = [];
    calls.activityPages = [];
    calls.sessionPages = [];
    calls.outsideVehiclePages = [];
    calls.diaryEnteredPages = [];
    calls.diaryExitedPages = [];
  });
  afterEach(() => vi.clearAllMocks());

  it('does nothing outside the daily Cairo window', async () => {
    const result = await runGrowthCleanupOncePerDay(atCairo(13, 30));
    expect(result.ran).toBe(false);
    expect(result.reason).toContain('outside_daily_window');
    expect(calls.queries).toHaveLength(0);
  });

  it('deletes expired idempotency records in bounded pages', async () => {
    // A short page means the query is exhausted, so a second page only
    // happens after a FULL (450-doc) first page.
    calls.idempotencyPages = [
      fullPage('doc'),
      [{ id: 'last', data: {} }],
      // third page returns empty → loop stops
    ];
    calls.sessionPages = [[]];

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 3));

    expect(result.ran).toBe(true);
    expect(result.idempotencyDeleted).toBe(451);
    expect(result.sessionIndexDeleted).toBe(0);
    expect(calls.batches).toHaveLength(2);
    expect(calls.batches[1]).toEqual(['x/last']);
  });

  it('never deletes active session_index entries', async () => {
    calls.idempotencyPages = [[]];
    calls.sessionPages = [
      [
        { id: 'dead-1', data: { isActive: false } },
        { id: 'alive', data: { isActive: true } },
        { id: 'dead-2', data: { isActive: undefined } }
      ]
    ];

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 0));

    expect(result.ran).toBe(true);
    expect(result.sessionIndexDeleted).toBe(2);
    expect(calls.batches[0]).toEqual(['x/dead-1', 'x/dead-2']);
  });
});

describe('growthCleanup — D4 families (2026-11-30)', () => {
  beforeEach(() => {
    calls.queries.length = 0;
    calls.batches.length = 0;
    calls.idempotencyPages = [];
    calls.activityPages = [];
    calls.sessionPages = [];
    calls.outsideVehiclePages = [];
    calls.diaryEnteredPages = [];
    calls.diaryExitedPages = [];
    calls.failGets = {};
  });
  afterEach(() => vi.clearAllMocks());

  it('deletes activity_logs entries already past their own expireAt', async () => {
    calls.idempotencyPages = [[]];
    calls.activityPages = [
      [{ id: 'log-1', data: { expireAt: 'old' } }, { id: 'log-2', data: { expireAt: 'old' } }]
    ];
    calls.sessionPages = [[]];

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 1));

    expect(result.activityLogsDeleted).toBe(2);
    expect(calls.queries).toContain('activity_logs');
    expect(calls.batches[0]).toEqual(['x/log-1', 'x/log-2']);
  });

  it('drains legacy pre-D5 outside vehicle shells through a collection-group query', async () => {
    calls.idempotencyPages = [[]];
    calls.activityPages = [[]];
    calls.sessionPages = [[]];
    calls.outsideVehiclePages = [
      [{ id: 'veh-1', data: { status: 'outside' } }, { id: 'veh-2', data: { status: 'outside' } }, { id: 'veh-3', data: { status: 'outside' } }]
    ];

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 1));

    expect(result.outsideVehiclesDeleted).toBe(3);
    expect(calls.queries).toContain('vehicles:outside');
    expect(calls.batches.some((batch: string[]) => batch.join(',').includes('veh-1'))).toBe(true);
  });

  it('deletes retired diary events by exact type and never touches money events', async () => {
    calls.idempotencyPages = [[]];
    calls.activityPages = [[]];
    calls.sessionPages = [[]];
    calls.outsideVehiclePages = [[]];
    calls.diaryEnteredPages = [[{ id: 'evt-in-1', data: { eventType: 'vehicle_entered' } }]];
    calls.diaryExitedPages = [[{ id: 'evt-out-1', data: { eventType: 'vehicle_exited' } }]];

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 1));

    expect(result.diaryEventsDeleted).toBe(2);
    // Exactly two event queries, one per retired diary type — commission,
    // refund and other money event types are never queried for deletion.
    const eventQueries = calls.queries.filter((query: string) => query.startsWith('events:'));
    expect(eventQueries).toEqual(['events:vehicle_entered', 'events:vehicle_exited']);
  });

  it('caps at the shared delete budget and warns instead of eating the production quota', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.idempotencyPages = [fullPage('doc'), fullPage('doc'), fullPage('doc')];
    calls.activityPages = [[{ id: 'log-1', data: {} }]];
    calls.sessionPages = [[]];
    calls.outsideVehiclePages = [[]];

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 2));

    // Default budget 1200: three full pages would be 1350, the third page is
    // trimmed to the remaining 300 — and the later families get nothing.
    expect(result.idempotencyDeleted).toBe(1200);
    expect(result.budgetExhausted).toBe(true);
    expect(result.activityLogsDeleted).toBe(0);
    expect(result.capReachedFamilies).toContain('idempotency_records');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('CAP REACHED'));
    warnSpy.mockRestore();
  });

  it('warns when a family exhausts its page cap even with budget left', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.idempotencyPages = Array.from({ length: 12 }, () => fullPage('doc'));

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 2), { deleteBudget: 100000 });

    expect(result.idempotencyDeleted).toBe(12 * 450);
    expect(result.budgetExhausted).toBe(false);
    expect(result.capReachedFamilies).toContain('idempotency_records');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('CAP REACHED'));
    warnSpy.mockRestore();
  });

  it('keeps draining later families when an earlier family errors out', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.activityPages = [[{ id: 'log-1', data: {} }]];
    calls.sessionPages = [[]];
    calls.outsideVehiclePages = [[]];
    // Make the idempotency query itself blow up (e.g. a translator gap).
    calls.failGets = { idempotency_records: true };

    const result = await runGrowthCleanupOncePerDay(atCairo(4, 2));

    expect(result.familyErrors.some((error) => error.startsWith('idempotency_records:'))).toBe(true);
    expect(result.activityLogsDeleted).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('CAP REACHED'));
    warnSpy.mockRestore();
  });
});
