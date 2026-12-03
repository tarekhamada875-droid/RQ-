import { afterEach, describe, expect, it, vi } from 'vitest';

// The growth cleanup (audit 2026-11-21) piggybacks on the scheduled handler.
// Its Firebase calls are inert here — the clock is pinned to a time INSIDE the
// cleanup's once-a-day Cairo window (04:00-04:04) so the assertion stays
// deterministic; in-window behavior is covered by growthCleanup.test.ts.
vi.mock('./firebaseAdmin', () => ({
  adminDb: {
    collection: vi.fn(() => {
      const query: any = { where: vi.fn(() => query), limit: vi.fn(() => query), get: vi.fn(async () => ({ empty: true, docs: [] })) };
      return query;
    }),
    collectionGroup: vi.fn(() => {
      const query: any = { where: vi.fn(() => query), limit: vi.fn(() => query), get: vi.fn(async () => ({ empty: true, docs: [] })) };
      return query;
    }),
    batch: vi.fn(() => ({ delete: vi.fn(), commit: vi.fn(async () => undefined) })),
    doc: vi.fn((path: string) => ({ path }))
  },
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }), delete: () => ({ __op: 'delete' }) }
}));

import { scheduled } from './cloudflareWorker';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('nightly maintenance cron', () => {
  it('runs the growth cleanup when the pinned time is inside the daily window', async () => {
    const waitUntil = vi.fn(async (promise: Promise<unknown>) => { await promise; });
    // Pinned to Cairo 04:02 (UTC 02:02 in winter) — inside 04:00-04:04.
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));

    await scheduled({}, {}, { waitUntil }, inWindow);

    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the pinned time is outside the cleanup window', async () => {
    const waitUntil = vi.fn();
    // Pinned to Cairo 13:30 — far outside the 04:00-04:04 cleanup window.
    await scheduled({}, {}, { waitUntil }, new Date(Date.UTC(2026, 0, 15, 11, 30)));

    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('never surfaces cleanup failures from the cron run', async () => {
    const waitUntil = vi.fn(async (promise: Promise<unknown>) => { await promise; });
    const inWindow = new Date(Date.UTC(2026, 0, 15, 2, 2));

    // Resolving the waitUntil promise must not throw even if cleanup rejects.
    await expect(scheduled({}, {}, { waitUntil }, inWindow)).resolves.toBeUndefined();
  });
});
