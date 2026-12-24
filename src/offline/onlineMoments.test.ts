/**
 * Online-moments tests (local-first Phase 4a, package model) — the wake-up
 * pass must be calm (never throws), idempotent, and a no-op without a garage
 * is off. The phone learns ONLY the immutable package expiry; no money
 * moves here any more (no box cut/settle exists).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { runOnlineMoment } from './onlineMoments';
import { setNotebookForTests } from './notebookInstance';
import type { NotebookGarageProfile, NotebookStorage } from './types';

const garageId = 'garage-1';

vi.mock('../services/garageService', () => ({
  garageService: {
    getGarageById: vi.fn()
  }
}));

vi.mock('../services/adminSubscriberService', () => ({
  adminSubscriberService: {},
  getSubscribersDelta: vi.fn()
}));

import { garageService } from '../services/garageService';
import { getSubscribersDelta } from '../services/adminSubscriberService';

const mockedGetGarage = vi.mocked(garageService.getGarageById);
const mockedGetSubscribers = vi.mocked(getSubscribersDelta);

function deltaPage(overrides: Partial<{
  changed: unknown[];
  deletedIds: string[];
  deletionsTruncated: boolean;
  activeCount: number;
  serverTime: number;
  syncCursor: number | null;
  fullSyncRequired: boolean;
  nextCursor: string | null;
  hasMore: boolean;
}> = {}): any {
  return {
    changed: [],
    deletedIds: [],
    deletionsTruncated: false,
    activeCount: 0,
    serverTime: 1_700_000_000_000,
    syncCursor: null,
    fullSyncRequired: false,
    nextCursor: null,
    hasMore: false,
    ...overrides
  };
}

async function seedProfile(storage: NotebookStorage, overrides: Partial<NotebookGarageProfile> = {}): Promise<void> {
  const profile: NotebookGarageProfile = {
    exists: true,
    isDeleting: false,
    isLocked: false,
    isSuspended: false,
    hourlyRate: 20,
    overnightRate: 100,
    lastTransactionDate: null,
    totalRevenue: 0,
    totalVehiclesOut: 0,
    packageEndsAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    subscribersSyncedAt: null,
    ...overrides
  };
  await storage.putGarageProfile(profile);
}

describe('runOnlineMoment', () => {
  let storage: NotebookStorage;

  beforeEach(() => {
    vi.resetAllMocks();
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
  });

  it('bootstraps EVERY garage on first run (all garages are local-first now)', async () => {
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      lastTransactionDate: '2026-12-13',
      totalRevenue: 900,
      totalVehiclesOut: 45,
      packageEndsAt: Date.now() + 10 * 24 * 60 * 60 * 1000
    } as any);
    mockedGetSubscribers.mockResolvedValue(deltaPage({
      changed: [
        { id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', ownerName: 'Ali', startDate: '2026-12-01', endDate: '2026-12-31' }
      ],
      activeCount: 1
    }));

    const summary = await runOnlineMoment(garageId);

    expect(summary.bootstrapped).toBe(true);
    expect(summary.ran).toBe(true);
    expect(summary.needsPin).toBe(false);

    const profile = await storage.getGarageProfile();
    expect(profile?.exists).toBe(true);
    expect(profile?.hourlyRate).toBe(25);
    expect(profile?.lastTransactionDate).toBe('2026-12-13');
    expect(typeof profile?.packageEndsAt).toBe('number');
    expect(typeof profile?.subscribersSyncedAt).toBe('number');

    const subs = await storage.listSubscribers();
    expect(subs).toHaveLength(1);
  });

  it('carries a null packageEndsAt when the server has none stamped', async () => {
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120
    } as any);
    mockedGetSubscribers.mockResolvedValue(deltaPage());

    await runOnlineMoment(garageId);

    const profile = await storage.getGarageProfile();
    expect(profile?.packageEndsAt).toBeNull();
  });

  it('syncs flags + rates + package expiry + subscribers on later runs', async () => {
    await seedProfile(storage, { hourlyRate: 1, isLocked: true, packageEndsAt: 1 });
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      isLocked: false,
      isSuspended: false,
      packageEndsAt: Date.now() + 5 * 24 * 60 * 60 * 1000
    } as any);
    mockedGetSubscribers.mockResolvedValue(deltaPage({
      changed: [
        { id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', ownerName: 'Ali', startDate: '2026-12-01', endDate: '2026-12-31' }
      ],
      activeCount: 1
    }));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(true);
    expect(summary.bootstrapped).toBe(false);

    const profile = await storage.getGarageProfile();
    expect(profile?.hourlyRate).toBe(25);
    expect(profile?.overnightRate).toBe(120);
    expect(profile?.isLocked).toBe(false);
    expect(profile?.packageEndsAt).toBeGreaterThan(1);

    const subs = await storage.listSubscribers();
    expect(subs).toHaveLength(1);
    expect(subs[0].plateNumberRaw).toBe('abc123');
  });

  it('mirrors the server deletion flag on later runs', async () => {
    await seedProfile(storage);
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      isDeleting: true
    } as any);
    mockedGetSubscribers.mockResolvedValue(deltaPage());

    await runOnlineMoment(garageId);
    expect((await storage.getGarageProfile())?.isDeleting).toBe(true);

    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      isDeleting: false
    } as any);
    await runOnlineMoment(garageId);
    expect((await storage.getGarageProfile())?.isDeleting).toBe(false);
  });

  it('bootstraps with the server deletion flag', async () => {
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      isDeleting: true
    } as any);
    mockedGetSubscribers.mockResolvedValue(deltaPage());

    await runOnlineMoment(garageId);

    expect((await storage.getGarageProfile())?.isDeleting).toBe(true);
  });

  it('preserves explicitly zero rates during later syncs', async () => {
    await seedProfile(storage, { hourlyRate: 20, overnightRate: 100 });
    mockedGetSubscribers.mockResolvedValue(deltaPage());
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 0,
      overnightRate: 50
    } as any);

    await runOnlineMoment(garageId);
    expect(await storage.getGarageProfile()).toMatchObject({ hourlyRate: 0, overnightRate: 50 });

    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 0
    } as any);
    await runOnlineMoment(garageId);
    expect(await storage.getGarageProfile()).toMatchObject({ hourlyRate: 25, overnightRate: 0 });
  });

  it('applies a delta: upserts the changed row, deletes the tombstoned one, saves the watermark', async () => {
    await seedProfile(storage, { subscribersSyncedAt: 1_000 });
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120
    } as any);
    mockedGetSubscribers.mockResolvedValue(deltaPage({
      changed: [
        { id: 's2', plateNumber: 'xyz 789', plateNumberRaw: 'xyz789', ownerName: 'Samir', startDate: '2026-12-01', endDate: '2026-12-31' }
      ],
      deletedIds: ['s1'],
      activeCount: 1
    }));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(true);
    expect(summary.errors).toHaveLength(0);

    const subs = await storage.listSubscribers();
    expect(subs).toHaveLength(1);
    expect(subs[0].id).toBe('s2');

    const profile = await storage.getGarageProfile();
    expect(profile?.subscribersSyncedAt).toBe(1_700_000_000_000);
  });

  it('persists and reuses the database event cursor', async () => {
    await seedProfile(storage, { subscribersSyncedAt: 1_000, subscribersSyncCursor: 7 });
    mockedGetGarage.mockResolvedValue({ id: garageId, name: 'g', hourlyRate: 25, overnightRate: 120 } as any);
    mockedGetSubscribers.mockResolvedValue(deltaPage({ activeCount: 0, serverTime: 2_000, syncCursor: 8 }));

    await runOnlineMoment(garageId);

    expect(mockedGetSubscribers).toHaveBeenCalledWith(garageId, 1_000, null, 7);
    expect(await storage.getGarageProfile()).toMatchObject({
      subscribersSyncedAt: 2_000,
      subscribersSyncCursor: 8
    });
  });

  it('fully replaces subscribers when a legacy watermark requires resync', async () => {
    await seedProfile(storage, { subscribersSyncedAt: 1_000 });
    await storage.putSubscriber({
      id: 'old', plateNumber: 'old 1', plateNumberRaw: 'old1', startDate: '2026-12-01', endDate: '2026-12-31'
    });
    mockedGetGarage.mockResolvedValue({ id: garageId, name: 'g', hourlyRate: 25, overnightRate: 120 } as any);
    mockedGetSubscribers
      .mockResolvedValueOnce(deltaPage({
        fullSyncRequired: true, deletionsTruncated: true, activeCount: 1, serverTime: 2_000, syncCursor: 4
      }))
      .mockResolvedValueOnce(deltaPage({
        changed: [{ id: 's1', plateNumber: 'a 1', plateNumberRaw: 'a1', startDate: '2026-12-01', endDate: '2026-12-31' }],
        activeCount: 1, serverTime: 3_000, syncCursor: 5
      }));

    await runOnlineMoment(garageId);

    expect(mockedGetSubscribers.mock.calls[0][1]).toBe(1_000);
    expect(mockedGetSubscribers.mock.calls[1][1]).toBe(0);
    expect(await storage.listSubscribers()).toEqual([expect.objectContaining({ id: 's1' })]);
    expect(await storage.getGarageProfile()).toMatchObject({
      subscribersSyncedAt: 3_000,
      subscribersSyncCursor: 5
    });
  });

  it('applies deletions on later event pages without triggering an unnecessary full replace', async () => {
    await seedProfile(storage, { subscribersSyncedAt: 1_000, subscribersSyncCursor: 7 });
    const subscriber = (id: string, plate: string) => ({
      id, plateNumber: plate, plateNumberRaw: plate, startDate: '2026-12-01', endDate: '2026-12-31'
    });
    await storage.putSubscriber(subscriber('s1', 'a1'));
    await storage.putSubscriber(subscriber('s2', 'b2'));
    mockedGetGarage.mockResolvedValue({ id: garageId, name: 'g', hourlyRate: 25, overnightRate: 120 } as any);
    mockedGetSubscribers
      .mockResolvedValueOnce(deltaPage({
        changed: [subscriber('s3', 'c3')], activeCount: 2, serverTime: 2_000, syncCursor: 8,
        nextCursor: 'page-2', hasMore: true
      }))
      .mockResolvedValueOnce(deltaPage({
        deletedIds: ['s2'], activeCount: 2, serverTime: 3_000, syncCursor: 9
      }));

    await runOnlineMoment(garageId);

    expect(mockedGetSubscribers).toHaveBeenCalledTimes(2);
    expect(mockedGetSubscribers.mock.calls[1][2]).toBe('page-2');
    expect(mockedGetSubscribers.mock.calls[1][3]).toBe(8);
    expect((await storage.listSubscribers()).map((entry) => entry.id).sort()).toEqual(['s1', 's3']);
    expect(await storage.getGarageProfile()).toMatchObject({
      subscribersSyncedAt: 3_000,
      subscribersSyncCursor: 9
    });
  });

  it('pages the delta until the server says stop (no subscriber cap)', async () => {
    await seedProfile(storage, { subscribersSyncedAt: 1_000 });
    mockedGetGarage.mockResolvedValue({ id: garageId, name: 'g', phone: '', hourlyRate: 25, overnightRate: 120 } as any);
    mockedGetSubscribers
      .mockResolvedValueOnce(deltaPage({
        changed: [{ id: 's1', plateNumber: 'a 1', plateNumberRaw: 'a1', startDate: '2026-12-01', endDate: '2026-12-31' }],
        activeCount: 3,
        nextCursor: 'page-2',
        hasMore: true
      }))
      .mockResolvedValueOnce(deltaPage({
        changed: [
          { id: 's2', plateNumber: 'b 2', plateNumberRaw: 'b2', startDate: '2026-12-01', endDate: '2026-12-31' },
          { id: 's3', plateNumber: 'c 3', plateNumberRaw: 'c3', startDate: '2026-12-01', endDate: '2026-12-31' }
        ],
        activeCount: 3
      }));

    await runOnlineMoment(garageId);

    const subs = await storage.listSubscribers();
    expect(subs).toHaveLength(3);
    expect(mockedGetSubscribers).toHaveBeenCalledTimes(2);
    expect(mockedGetSubscribers.mock.calls[1][2]).toBe('page-2');
  });

  it('falls back to a full replace when the count reconciliation fails', async () => {
    await seedProfile(storage, { subscribersSyncedAt: 1_000 });
    mockedGetGarage.mockResolvedValue({ id: garageId, name: 'g', phone: '', hourlyRate: 25, overnightRate: 120 } as any);
    mockedGetSubscribers
      .mockResolvedValueOnce(deltaPage({
        changed: [{ id: 's2', plateNumber: 'x 9', plateNumberRaw: 'x9', startDate: '2026-12-01', endDate: '2026-12-31' }],
        activeCount: 7,
        serverTime: 2_000
      }))
      .mockResolvedValueOnce(deltaPage({
        changed: [
          { id: 's1', plateNumber: 'a 1', plateNumberRaw: 'a1', startDate: '2026-12-01', endDate: '2026-12-31' },
          { id: 's2', plateNumber: 'x 9', plateNumberRaw: 'x9', startDate: '2026-12-01', endDate: '2026-12-31' }
        ],
        activeCount: 2,
        serverTime: 3_000
      }));

    await runOnlineMoment(garageId);

    const subs = await storage.listSubscribers();
    expect(subs).toHaveLength(2);
    expect(subs.map((s) => s.id).sort()).toEqual(['s1', 's2']);

    const profile = await storage.getGarageProfile();
    expect(profile?.subscribersSyncedAt).toBe(3_000);
  });

  it('keeps the old watermark when a delta page fails mid-sync', async () => {
    await seedProfile(storage, { subscribersSyncedAt: 1_000 });
    mockedGetGarage.mockResolvedValue({ id: garageId, name: 'g', phone: '', hourlyRate: 25, overnightRate: 120 } as any);
    mockedGetSubscribers
      .mockResolvedValueOnce(deltaPage({
        changed: [{ id: 's1', plateNumber: 'a 1', plateNumberRaw: 'a1', startDate: '2026-12-01', endDate: '2026-12-31' }],
        activeCount: 2,
        nextCursor: 'page-2',
        hasMore: true
      }))
      .mockRejectedValueOnce(new Error('connection lost'));

    const summary = await runOnlineMoment(garageId);

    expect(summary.errors.some((message) => message.includes('connection lost'))).toBe(true);

    const profile = await storage.getGarageProfile();
    expect(profile?.subscribersSyncedAt).toBe(1_000);
  });

  it('never throws when the notebook profile cannot be read', async () => {
    vi.spyOn(storage, 'getGarageProfile').mockRejectedValue(new Error('notebook unavailable'));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(false);
    expect(summary.errors.some((message) => message.includes('notebook unavailable'))).toBe(true);
  });

  it('never throws when first-run notebook bootstrap cannot be saved', async () => {
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120
    } as any);
    vi.spyOn(storage, 'putGarageProfile').mockRejectedValue(new Error('notebook write unavailable'));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(false);
    expect(summary.bootstrapped).toBe(false);
    expect(summary.errors.some((message) => message.includes('notebook write unavailable'))).toBe(true);
  });

  it('never throws when the server calls fail — errors land in the summary', async () => {
    await seedProfile(storage);
    mockedGetGarage.mockRejectedValue(new Error('network down'));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(true);
    expect(summary.errors.length).toBeGreaterThan(0);
    expect(summary.errors[0]).toContain('network down');
  });

  it('sets needsPin on an auth failure (session too old — one PIN entry settles it)', async () => {
    await seedProfile(storage);
    const { ApiError } = await import('../api/apiClient');
    class FakeApiError extends ApiError {
      constructor() { super('unauthorized', { status: 401, code: 'UNAUTHORIZED' }); }
    }
    const err = new FakeApiError();
    mockedGetGarage.mockRejectedValue(err);

    const summary = await runOnlineMoment(garageId);

    expect(summary.needsPin).toBe(true);
    expect(summary.ran).toBe(true);
  });
});
