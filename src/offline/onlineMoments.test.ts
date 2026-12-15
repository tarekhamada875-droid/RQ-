/**
 * Online-moments tests (local-first Phase 4a, package model) — the wake-up
 * pass must be calm (never throws), idempotent, and a no-op when the flag
 * is off. The phone learns ONLY the immutable package expiry; no money
 * moves here any more (no box cut/settle exists).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { runOnlineMoment } from './onlineMoments';
import { setNotebookForTests } from './notebookInstance';
import { setLocalFirstEnabled } from './flag';
import type { NotebookGarageProfile, NotebookStorage } from './types';

const garageId = 'garage-1';

vi.mock('../services/garageService', () => ({
  garageService: {
    getGarageById: vi.fn()
  }
}));

vi.mock('../services/adminSubscriberService', () => ({
  adminSubscriberService: {
    getMoreSubscribers: vi.fn()
  }
}));

import { garageService } from '../services/garageService';
import { adminSubscriberService } from '../services/adminSubscriberService';

const mockedGetGarage = vi.mocked(garageService.getGarageById);
const mockedGetSubscribers = vi.mocked(adminSubscriberService.getMoreSubscribers);

async function seedProfile(storage: NotebookStorage, overrides: Partial<NotebookGarageProfile> = {}): Promise<void> {
  const profile: NotebookGarageProfile = {
    exists: true,
    isDeleting: false,
    isLocked: false,
    isSuspended: false,
    hourlyRate: 20,
    overnightRate: 100,
    todayCount: 0,
    lastTransactionDate: null,
    todayRevenue: 0,
    totalRevenue: 0,
    totalVehiclesOut: 0,
    packageEndsAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    ...overrides
  };
  await storage.putGarageProfile(profile);
}

describe('runOnlineMoment', () => {
  let storage: NotebookStorage;

  beforeEach(() => {
    vi.resetAllMocks();
    setLocalFirstEnabled(true);
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
  });

  it('is a no-op when the flag is off', async () => {
    setLocalFirstEnabled(false);
    const summary = await runOnlineMoment(garageId);
    expect(summary.ran).toBe(false);
    expect(mockedGetGarage).not.toHaveBeenCalled();
  });

  it('bootstraps EVERY garage on first run (all garages are local-first now)', async () => {
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      todayCount: 3,
      lastTransactionDate: '2026-12-13',
      todayRevenue: 60,
      totalRevenue: 900,
      totalVehiclesOut: 45,
      packageEndsAt: Date.now() + 10 * 24 * 60 * 60 * 1000
    } as any);
    mockedGetSubscribers.mockResolvedValue({
      subscribers: [
        { id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', ownerName: 'Ali', startDate: '2026-12-01', endDate: '2026-12-31' }
      ] as any,
      lastDoc: null,
      hasMore: false
    });

    const summary = await runOnlineMoment(garageId);

    expect(summary.bootstrapped).toBe(true);
    expect(summary.ran).toBe(true);
    expect(summary.needsPin).toBe(false);

    const profile = await storage.getGarageProfile();
    expect(profile?.exists).toBe(true);
    expect(profile?.hourlyRate).toBe(25);
    expect(profile?.todayCount).toBe(3);
    expect(profile?.lastTransactionDate).toBe('2026-12-13');
    expect(typeof profile?.packageEndsAt).toBe('number');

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
    mockedGetSubscribers.mockResolvedValue({ subscribers: [], lastDoc: null, hasMore: false });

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
    mockedGetSubscribers.mockResolvedValue({
      subscribers: [
        { id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', ownerName: 'Ali', startDate: '2026-12-01', endDate: '2026-12-31' }
      ] as any,
      lastDoc: null,
      hasMore: false
    });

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
