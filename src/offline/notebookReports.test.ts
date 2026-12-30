/**
 * Notebook reports tests — the garage's private numbers answered from the
 * phone. Every notebook entry is a PAID entry (active subscribers are
 * refused at check-in), so totalCost sums ARE the collected cash.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { notebookDailyReport, notebookMonthlyReport } from './notebookReports';
import { setNotebookForTests } from './notebookInstance';
import { getCairoDateKey } from '../../shared/domain/cairoDate';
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
    lastTransactionDate: null,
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

  it('counts only cars exited TODAY, split by type, revenue summed from today exits (never a stored counter)', async () => {
    await seedProfile(storage);
    // Noon UTC on today's Cairo calendar date is always inside that same
    // Cairo day (Cairo is UTC+2/+3). Seeding from "now minus N hours" instead
    // broke every night between 00:00 and 02:00 Cairo, when those timestamps
    // fell on the previous Cairo day.
    const [year, month, day] = getCairoDateKey(new Date()).split('-').map(Number);
    const noonUtc = Date.UTC(year, month - 1, day, 12, 0, 0);
    await storage.putCar(car({ plateNumberRaw: 'a1', exitTime: noonUtc - HOUR_MS, type: 'hourly', totalCost: 20 }));
    await storage.putCar(car({ plateNumberRaw: 'a2', exitTime: noonUtc - 2 * HOUR_MS, type: 'overnight', totalCost: 20 }));
    await storage.putCar(car({ plateNumberRaw: 'a3', exitTime: noonUtc - 2 * DAY_MS, type: 'hourly', totalCost: 500 }));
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

  it('uses Cairo calendar days and excludes non-outside visits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    try {
      await storage.putCar(car({ plateNumberRaw: 'old', exitTime: new Date('2026-11-15T12:00:00Z').getTime(), totalCost: 999 }));
      await storage.putCar(car({ plateNumberRaw: 'cutoff', exitTime: new Date('2026-11-16T12:00:00Z').getTime(), totalCost: 20 }));
      await storage.putCar(car({ plateNumberRaw: 'today', exitTime: new Date('2026-12-15T12:00:00Z').getTime(), totalCost: 30 }));
      await storage.putCar(car({ plateNumberRaw: 'inside', exitTime: new Date('2026-12-14T12:00:00Z').getTime(), status: 'inside', totalCost: 500 }));

      const report = await notebookMonthlyReport(storage);

      expect(report).toEqual({ totalRevenue: 50, daysWithData: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns zeros when the notebook is empty', async () => {
    const report = await notebookMonthlyReport(storage);
    expect(report).toEqual({ totalRevenue: 0, daysWithData: 0 });
  });
});
