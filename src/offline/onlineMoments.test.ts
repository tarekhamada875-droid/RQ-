/**
 * Online-moments tests (local-first Phase 4a) — the wake-up pass must be
 * calm (never throws), ordered (settle → sync → cut), and a no-op when the
 * flag is off or the garage has no notebook. The money path is pinned:
 * burned chips settle home BEFORE a new box is cut, and no box is cut when
 * the wallet is empty.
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

vi.mock('./boxService', () => ({
  cutChipBox: vi.fn(),
  settleChipBox: vi.fn()
}));

vi.mock('../services/vehicleService', () => ({
  vehicleService: {
    getInsideVehicles: vi.fn()
  }
}));

import { garageService } from '../services/garageService';
import { adminSubscriberService } from '../services/adminSubscriberService';
import { vehicleService } from '../services/vehicleService';
import { cutChipBox, settleChipBox } from './boxService';

const mockedGetGarage = vi.mocked(garageService.getGarageById);
const mockedGetSubscribers = vi.mocked(adminSubscriberService.getMoreSubscribers);
const mockedCut = vi.mocked(cutChipBox);
const mockedSettle = vi.mocked(settleChipBox);
const mockedGetInside = vi.mocked(vehicleService.getInsideVehicles);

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

  it('is a no-op when the garage has no notebook and is NOT a credit garage', async () => {
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      billingModel: 'subscription'
    } as any);

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(false);
    expect(summary.bootstrapped).toBe(false);
    expect(await storage.getGarageProfile()).toBeNull();
  });

  it('bootstraps a credit garage on first run: profile, inside cars, subscribers, first box', async () => {
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      credits: 7,
      todayCount: 3,
      lastTransactionDate: '2026-12-13',
      todayRevenue: 60,
      totalRevenue: 900,
      totalVehiclesOut: 45
    } as any);
    mockedGetSubscribers.mockResolvedValue({
      subscribers: [
        { id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', ownerName: 'Ali', startDate: '2026-12-01', endDate: '2026-12-31' }
      ] as any,
      lastDoc: null,
      hasMore: false
    });
    mockedGetInside.mockResolvedValue([
      {
        id: 'xyz789',
        plateNumber: 'xyz 789',
        plateNumberRaw: 'xyz789',
        type: 'hourly',
        status: 'inside',
        entryTime: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
        isSubscriber: false,
        staffName: 'Ali',
        enteredByEntityId: garageId,
        enteredByRole: 'garage'
      }
    ] as any);
    mockedCut.mockResolvedValue({ ok: true, box: {} as any, walletAfter: 0 });

    const summary = await runOnlineMoment(garageId);

    expect(summary.bootstrapped).toBe(true);
    expect(summary.ran).toBe(true);
    expect(summary.cut).toBe(true);
    expect(mockedCut).toHaveBeenCalledTimes(1);

    const profile = await storage.getGarageProfile();
    expect(profile?.exists).toBe(true);
    expect(profile?.hourlyRate).toBe(25);
    expect(profile?.todayCount).toBe(3);
    expect(profile?.lastTransactionDate).toBe('2026-12-13');

    const imported = await storage.getCar('xyz789');
    expect(imported?.status).toBe('inside');
    expect(imported?.enteredByEntityId).toBe(garageId);
    expect(imported?.chipSeq).toBeNull();

    const subs = await storage.listSubscribers();
    expect(subs).toHaveLength(1);
  });

  it('syncs flags + rates + subscribers, then cuts a box when the wallet has credits', async () => {
    await seedProfile(storage, { hourlyRate: 1, isLocked: true });
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      credits: 7,
      isLocked: false,
      isSuspended: false
    } as any);
    mockedGetSubscribers.mockResolvedValue({
      subscribers: [
        { id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', ownerName: 'Ali', startDate: '2026-12-01', endDate: '2026-12-31' }
      ] as any,
      lastDoc: null,
      hasMore: false
    });
    mockedCut.mockResolvedValue({ ok: true, box: {} as any, walletAfter: 0 });

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(true);
    expect(summary.cut).toBe(true);
    expect(mockedCut).toHaveBeenCalledTimes(1);

    const profile = await storage.getGarageProfile();
    expect(profile?.hourlyRate).toBe(25);
    expect(profile?.overnightRate).toBe(120);
    expect(profile?.isLocked).toBe(false);

    const subs = await storage.listSubscribers();
    expect(subs).toHaveLength(1);
    expect(subs[0].plateNumberRaw).toBe('abc123');
  });

  it('settles burned chips then re-cuts the returned money into a fresh box', async () => {
    await seedProfile(storage);
    await storage.putBox({
      boxId: 'box_1',
      token: 'tok',
      chips: 5,
      deviceId: 'dev-1',
      issuedAt: Date.now(),
      burnedSeqs: [1],
      burnedPlates: { 1: 'abc123' }
    });
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      credits: 4
    } as any);
    mockedGetSubscribers.mockResolvedValue({ subscribers: [], lastDoc: null, hasMore: false });
    mockedSettle.mockImplementation(async () => {
      await storage.clearBox();
      return { ok: true, chipsReturned: 4 };
    });
    mockedCut.mockResolvedValue({ ok: true, box: {} as any, walletAfter: 0 });

    const summary = await runOnlineMoment(garageId);

    expect(summary.settled).toBe(true);
    expect(mockedSettle).toHaveBeenCalledTimes(1);
    expect(summary.cut).toBe(true);
    expect(mockedCut).toHaveBeenCalledTimes(1);
  });

  it('does not settle or cut while an untouched box is active and the wallet is empty', async () => {
    await seedProfile(storage);
    await storage.putBox({
      boxId: 'box_1',
      token: 'tok',
      chips: 5,
      deviceId: 'dev-1',
      issuedAt: Date.now(),
      burnedSeqs: [],
      burnedPlates: {}
    });
    mockedGetGarage.mockResolvedValue({
      id: garageId,
      name: 'g',
      phone: '',
      hourlyRate: 25,
      overnightRate: 120,
      credits: 0
    } as any);
    mockedGetSubscribers.mockResolvedValue({ subscribers: [], lastDoc: null, hasMore: false });

    const summary = await runOnlineMoment(garageId);

    expect(mockedSettle).not.toHaveBeenCalled();
    expect(mockedCut).not.toHaveBeenCalled();
    expect(summary.cut).toBe(false);
    expect(await storage.getBox()).not.toBeNull();
  });

  it('never throws when the bank calls fail — errors land in the summary', async () => {
    await seedProfile(storage);
    mockedGetGarage.mockRejectedValue(new Error('network down'));

    const summary = await runOnlineMoment(garageId);

    expect(summary.ran).toBe(true);
    expect(summary.cut).toBe(false);
    expect(summary.errors.length).toBeGreaterThan(0);
    expect(summary.errors[0]).toContain('network down');
  });
});
