/**
 * Local vehicle service tests — pins the ENVELOPE contract the hook depends
 * on: check-in returns {success, data:{vehicle}} and checkout {success, cost}
 * — NO counters, NO money fields (owner simplification 2026-12-17: the
 * counter and the reports read the notebook directly, so the envelopes carry
 * only what the app reads); errors carry the SAME Arabic strings the Worker
 * sends so the hook's phrase matching behaves identically offline.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { createLocalVehicleService } from './localVehicleService';
import { setNotebookForTests } from './notebookInstance';
import { getCairoDateKey } from '../../shared/domain/cairoDate';
import type { NotebookGarageProfile, NotebookStorage } from './types';

vi.mock('../services/deviceSession', () => ({
  getDeviceSessionUser: () => ({ uid: 'garage-uid-1' })
}));

import { notebookCheckIn } from './engine';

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

describe('localVehicleService', () => {
  let storage: NotebookStorage;
  const service = createLocalVehicleService(() => Promise.resolve(storageRef));
  let storageRef: NotebookStorage;

  beforeEach(() => {
    storageRef = createMemoryNotebookStorage();
    setNotebookForTests(storageRef);
    storage = storageRef;
  });

  it('check-in returns the hook envelope and never touches the wallet credits field', async () => {
    await seedProfile(storage);

    const res = await service.checkInVehicle('garage-1', {
      plateNumber: 'abc 123',
      plateNumberRaw: 'abc123',
      type: 'hourly'
    });

    expect(res.success).toBe(true);
    const data = (res as { success: true; data: Record<string, unknown> }).data;
    expect(data.credits).toBeUndefined();
    expect(data.carsInside).toBeUndefined();
    expect(data.dailyCount).toBeUndefined();
    expect((data.vehicle as { plateNumberRaw: string }).plateNumberRaw).toBe('abc123');
  });

  it('already-inside refusal carries the exact Arabic server message', async () => {
    await seedProfile(storage);
    const now = Date.now();
    await notebookCheckIn(storage, {
      plateRaw: 'abc123',
      plateNumber: 'abc 123',
      type: 'hourly',
      today: '2026-12-14',
      actor: { uid: 'garage-uid-1', role: 'garage', entityId: 'garage-1', staffName: 'مدير الجراج' },
      now
    });

    const res = await service.checkInVehicle('garage-1', {
      plateNumber: 'abc 123',
      plateNumberRaw: 'abc123',
      type: 'hourly'
    });

    expect(res.success).toBe(false);
    expect((res as { success: false; error: string }).error).toBe('هذه السيارة موجودة بالفعل بالداخل');
    const envelope = (res as { envelope?: { vehicle?: unknown } }).envelope;
    expect((envelope?.vehicle as { plateNumberRaw?: string })?.plateNumberRaw).toBe('abc123');
  });

  it('expired package check-in carries the Arabic PACKAGE_EXPIRED message', async () => {
    await seedProfile(storage, { packageEndsAt: Date.now() - 1000 });

    const res = await service.checkInVehicle('garage-1', {
      plateNumber: 'abc 123',
      plateNumberRaw: 'abc123',
      type: 'hourly'
    });

    expect(res.success).toBe(false);
    expect((res as { success: false; error: string }).error).toBe(
      'انتهت الباقة — جدّد الباقة قبل إدخال سيارات جديدة'
    );
  });

  it('check-out returns the flat settlement envelope the hook patches from', async () => {
    await seedProfile(storage);
    // 2.5h keeps the elapsed window far from an hour boundary, so the two
    // Date.now() reads (service call vs assertion) can never straddle an
    // hour edge and disagree on the ceil(). Entry day is derived, never
    // hard-coded — a hard-coded day breaks at Cairo midnight.
    const entry = Date.now() - (2 * 60 + 30) * 60 * 1000;
    await notebookCheckIn(storage, {
      plateRaw: 'abc123',
      plateNumber: 'abc 123',
      type: 'hourly',
      today: getCairoDateKey(new Date(entry)),
      actor: { uid: 'garage-uid-1', role: 'garage', entityId: 'garage-1', staffName: 'مدير الجراج' },
      now: entry
    });

    const car = await storage.getCar('abc123');
    const res = await service.checkOutVehicle('garage-1', 'abc123');

    expect(res.success).toBe(true);
    const out = res as { success: true; cost: number; carsInside?: number; todayRevenue?: number };
    const hours = Math.max(1, Math.ceil((Date.now() - Number(car?.entryTime)) / (1000 * 60 * 60)));
    expect(out.cost).toBe(Math.min(999, hours * 20));
    expect(out.carsInside).toBeUndefined();
    expect(out.todayRevenue).toBeUndefined();
  });

  it('ignores an active monthly subscriber check-in without storing a car', async () => {
    await seedProfile(storage);
    const today = getCairoDateKey(new Date());
    await storage.replaceSubscribers([
      { id: 's1', plateNumber: 'abc 123', plateNumberRaw: 'abc123', name: 'Ali', startDate: today, endDate: today }
    ]);

    const res = await service.checkInVehicle('garage-1', {
      plateNumber: 'abc 123',
      plateNumberRaw: 'abc123',
      type: 'hourly'
    });

    expect(res).toEqual({ success: true, data: { ignored: true } });
    expect(await storage.getCar('abc123')).toBeNull();
  });
});
