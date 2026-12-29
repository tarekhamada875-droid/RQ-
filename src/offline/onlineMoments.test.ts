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

import { garageService } from '../services/garageService';

const mockedGetGarage = vi.mocked(garageService.getGarageById);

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

function garage(overrides: Record<string, unknown> = {}) {
  return {
    id: garageId,
    name: 'g',
    phone: '',
    hourlyRate: 25,
    overnightRate: 120,
    ...overrides
  } as any;
}

describe('runOnlineMoment', () => {
  let storage: NotebookStorage;

  beforeEach(() => {
    vi.resetAllMocks();
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
  });

  it('bootstraps the garage profile without replacing local subscribers', async () => {
    await storage.putSubscriber({
      id: 'local-subscriber',
      garageId,
      plateNumber: 'ABC 123',
      plateNumberRaw: 'ABC123',
      ownerName: 'Local Owner',
      phone: '01000000000',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    });
    mockedGetGarage.mockResolvedValue(garage({ packageEndsAt: Date.now() + 10 * 24 * 60 * 60 * 1000 }));

    const summary = await runOnlineMoment(garageId);

    expect(summary.bootstrapped).toBe(true);
    expect(summary.ran).toBe(true);
    expect(summary.needsPin).toBe(false);
    expect((await storage.getGarageProfile())?.packageEndsAt).toEqual(expect.any(Number));
    expect(await storage.listSubscribers()).toEqual([
      expect.objectContaining({ id: 'local-subscriber', ownerName: 'Local Owner' }),
    ]);
  });

  it('carries a null packageEndsAt when the server has none stamped', async () => {
    mockedGetGarage.mockResolvedValue(garage());

    await runOnlineMoment(garageId);

    expect((await storage.getGarageProfile())?.packageEndsAt).toBeNull();
  });

  it('syncs flags, rates, and expiry while preserving local subscribers', async () => {
    await seedProfile(storage, { hourlyRate: 1, isLocked: true, packageEndsAt: 1 });
    await storage.putSubscriber({
      id: 'local-subscriber',
      garageId,
      plateNumber: 'ABC 123',
      plateNumberRaw: 'ABC123',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    });
    mockedGetGarage.mockResolvedValue(garage({
      isLocked: false,
      isSuspended: false,
      packageEndsAt: Date.now() + 5 * 24 * 60 * 60 * 1000,
    }));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(true);
    expect(summary.bootstrapped).toBe(false);
    const profile = await storage.getGarageProfile();
    expect(profile).toMatchObject({ hourlyRate: 25, overnightRate: 120, isLocked: false });
    expect(profile?.packageEndsAt).toBeGreaterThan(1);
    expect(await storage.listSubscribers()).toEqual([
      expect.objectContaining({ id: 'local-subscriber', plateNumberRaw: 'ABC123' }),
    ]);
  });

  it('mirrors the server deletion flag on later runs', async () => {
    await seedProfile(storage);
    mockedGetGarage.mockResolvedValue(garage({ isDeleting: true }));
    await runOnlineMoment(garageId);
    expect((await storage.getGarageProfile())?.isDeleting).toBe(true);

    mockedGetGarage.mockResolvedValue(garage({ isDeleting: false }));
    await runOnlineMoment(garageId);
    expect((await storage.getGarageProfile())?.isDeleting).toBe(false);
  });

  it('preserves explicitly zero rates during later syncs', async () => {
    await seedProfile(storage);
    mockedGetGarage.mockResolvedValue(garage({ hourlyRate: 0, overnightRate: 50 }));
    await runOnlineMoment(garageId);
    expect(await storage.getGarageProfile()).toMatchObject({ hourlyRate: 0, overnightRate: 50 });

    mockedGetGarage.mockResolvedValue(garage({ hourlyRate: 25, overnightRate: 0 }));
    await runOnlineMoment(garageId);
    expect(await storage.getGarageProfile()).toMatchObject({ hourlyRate: 25, overnightRate: 0 });
  });

  it('never throws when the notebook profile cannot be read', async () => {
    vi.spyOn(storage, 'getGarageProfile').mockRejectedValue(new Error('notebook unavailable'));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(false);
    expect(summary.errors.some((message) => message.includes('notebook unavailable'))).toBe(true);
  });

  it('never throws when first-run notebook bootstrap cannot be saved', async () => {
    mockedGetGarage.mockResolvedValue(garage());
    vi.spyOn(storage, 'putGarageProfile').mockRejectedValue(new Error('notebook write unavailable'));

    const summary = await runOnlineMoment(garageId);

    expect(summary.errors.some((message) => message.includes('notebook write unavailable'))).toBe(true);
  });
});
