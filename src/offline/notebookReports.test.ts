/**
 * Notebook reports tests — the garage's private numbers answered from the
 * phone. Every notebook entry is a PAID entry (active subscribers are
 * refused at check-in), so totalCost sums ARE the collected cash.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { notebookDailyReport, notebookMonthlyReport } from './notebookReports';
import { setNotebookForTests } from './notebookInstance';
import type { NotebookCarRecord, NotebookGarageProfile, NotebookStorage } from './types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function seedProfile(storage: NotebookStorage, overrides: Partial<NotebookGarageProfile> = {}): Promise<void> {
  const profile: NotebookGarageProfile = {
    exists: true,
    isDeleting: false,
    isLocked: false,
    isSuspended: false,
    hourlyRate: 20,
    overnightRate: 100,
    todayCount: 2,
    lastTransactionDate: null,
    todayRevenue: 40,
    totalRevenue: 500,
    totalVehiclesOut: 25,
    packageEndsAt: null,
    subscribersSyncedAt: null,
    ...overrides
  };
  await storage.putGarageProfile(profile);
}

function car(overrides: Partial<NotebookCarRecord> & { plateNumberRaw: string; exitTime: number | null }): NotebookCarRecord {
  return {
    id: overrides.plateNumberRaw,
    plateNumber: overrides.plateNumberRaw,
    type: 'hourly',
    status: 'outside',
    isSubscriber: false,
    entryTime: Date.now() - 3 * HOUR_MS,
    totalCost: 20,
    enteredByUid: 'g',
    enteredByEntityId: 'g',
    enteredByRole: 'garage',
    enteredByName: '',
    chipSeq: 1,
    ...overrides
  } as NotebookCarRecord;
}

describe('notebookDailyReport', () => {
  let storage: NotebookStorage;

  beforeEach(() => {
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
  });

  it('returns zeros honestly when no profile exists', async () => {
    const report = await notebookDailyReport(storage);
    expect(report).toEqual({ totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 });
  });

  it('counts only cars exited TODAY, split by type, revenue from the profile', async () => {
    await seedProfile(storage, { todayRevenue: 40 });
    const now = Date.now();
    await storage.putCar(car({ plateNumberRaw: 'a1', exitTime: now - HOUR_MS, type: 'hourly', totalCost: 20 }));
    await storage.putCar(car({ plateNumberRaw: 'a2', exitTime: now - 2 * HOUR_MS, type: 'overnight', totalCost: 20 }));
    await storage.putCar(car({ plateNumberRaw: 'a3', exitTime: now - 2 * DAY_MS, type: 'hourly', totalCost: 20 }));
    await storage.putCar(car({ plateNumberRaw: 'a4', exitTime: null, status: 'inside', totalCost: null }));

    const report = await notebookDailyReport(storage);

    expect(report.totalExited).toBe(2);
    expect(report.hourlyExited).toBe(1);
    expect(report.overnightExited).toBe(1);
    expect(report.todayRevenue).toBe(40);
  });
});

describe('notebookMonthlyReport', () => {
  let storage: NotebookStorage;

  beforeEach(() => {
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
  });

  it('sums the last 30 days of paid history and counts days with data', async () => {
    const now = Date.now();
    await storage.putCar(car({ plateNumberRaw: 'a1', exitTime: now - HOUR_MS, totalCost: 20 }));
    await storage.putCar(car({ plateNumberRaw: 'a2', exitTime: now - HOUR_MS, totalCost: 30 }));
    await storage.putCar(car({ plateNumberRaw: 'a3', exitTime: now - 3 * DAY_MS, totalCost: 50 }));
    await storage.putCar(car({ plateNumberRaw: 'old', exitTime: now - 40 * DAY_MS, totalCost: 999 }));
    await storage.putCar(car({ plateNumberRaw: 'inside', exitTime: null, status: 'inside', totalCost: null }));

    const report = await notebookMonthlyReport(storage);

    expect(report.totalRevenue).toBe(100);
    expect(report.daysWithData).toBe(2);
  });

  it('returns zeros when the notebook is empty', async () => {
    const report = await notebookMonthlyReport(storage);
    expect(report).toEqual({ totalRevenue: 0, daysWithData: 0 });
  });
});
