import { describe, expect, it } from 'vitest';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  backupFileName,
  buildBackup,
  parseBackup,
  restoreBackup,
} from './backup';
import { createMemoryNotebookStorage } from './memoryStorage';
import type { NotebookCarRecord, NotebookGarageProfile, NotebookSubscriber } from './types';

const GARAGE_ID = 'garage-1';

const profile: NotebookGarageProfile = {
  exists: true,
  isDeleting: false,
  isLocked: false,
  isSuspended: false,
  hourlyRate: 10,
  overnightRate: 20,
  lastTransactionDate: '2026-12-18',
  totalRevenue: 1500,
  totalVehiclesOut: 120,
  packageEndsAt: 1893456000000,
  subscribersSyncedAt: 1766000000000,
};

const car = (plateRaw: string, status: 'inside' | 'outside'): NotebookCarRecord => ({
  id: plateRaw,
  plateNumber: plateRaw,
  plateNumberRaw: plateRaw,
  type: 'car',
  status,
  isSubscriber: false,
  entryTime: 1766000000000,
  exitTime: status === 'outside' ? 1766003600000 : null,
  totalCost: status === 'outside' ? 10 : null,
  enteredByUid: 'uid-1',
  enteredByEntityId: GARAGE_ID,
  enteredByRole: 'garage',
  enteredByName: 'attendant',
});

const subscriber: NotebookSubscriber = {
  id: 'sub-1',
  plateNumber: 'أ ب ج',
  plateNumberRaw: 'ابج123',
  name: 'عميل',
  ownerName: 'عميل',
  phone: '01000000000',
  garageId: GARAGE_ID,
  createdAt: 1766000000000,
  startDate: '2026-12-01',
  endDate: '2027-01-01',
};

describe('backupFileName', () => {
  it('uses an Arabic-only name with garage name and full Arabic date', () => {
    const name = backupFileName('جراج النصر', new Date(2026, 11, 18, 21, 30).getTime());
    expect(name).toBe('نسخة جراج النصر ١٨ ديسمبر ٢٠٢٦.json');
    expect(name.replace(/\.json$/, '')).not.toMatch(/[A-Za-z]/);
  });

  it('strips characters that break file names', () => {
    const name = backupFileName('جراج: A/B?', new Date(2026, 0, 2).getTime());
    expect(name).toBe('نسخة جراج AB ٢ يناير ٢٠٢٦.json');
  });

  it('falls back when the name is empty', () => {
    const name = backupFileName('   ', new Date(2026, 0, 2).getTime());
    expect(name).toBe('نسخة جراج ٢ يناير ٢٠٢٦.json');
  });
});

describe('buildBackup', () => {
  it('collects profile, full car history and subscribers with stamps', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(profile);
    await storage.putCar(car('abc123', 'inside'));
    await storage.putCar(car('xyz789', 'outside'));
    await storage.replaceSubscribers([subscriber]);

    const backup = await buildBackup(storage, GARAGE_ID, 1766000000000);

    expect(backup.format).toBe(BACKUP_FORMAT);
    expect(backup.version).toBe(BACKUP_VERSION);
    expect(backup.garageId).toBe(GARAGE_ID);
    expect(backup.createdAt).toBe(1766000000000);
    expect(backup.profile).toEqual(profile);
    expect(backup.cars).toHaveLength(2);
    expect(backup.subscribers).toHaveLength(1);
  });
});

describe('parseBackup', () => {
  it('accepts a valid backup for the same garage', async () => {
    const storage = createMemoryNotebookStorage();
    const backup = await buildBackup(storage, GARAGE_ID);
    const result = parseBackup(JSON.stringify(backup), GARAGE_ID);
    expect(result).toEqual({ ok: true, backup });
  });

  it('rejects random json as not-backup', () => {
    expect(parseBackup('{"hello":"world"}', GARAGE_ID)).toEqual({
      ok: false,
      error: 'not-backup',
    });
    expect(parseBackup('not json at all', GARAGE_ID)).toEqual({
      ok: false,
      error: 'not-backup',
    });
  });

  it('rejects a backup belonging to another garage', async () => {
    const storage = createMemoryNotebookStorage();
    const backup = await buildBackup(storage, 'garage-other');
    expect(parseBackup(JSON.stringify(backup), GARAGE_ID)).toEqual({
      ok: false,
      error: 'wrong-garage',
    });
  });

  it('rejects a version newer than this app knows', () => {
    const raw = JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION + 1,
      garageId: GARAGE_ID,
      createdAt: 0,
      profile: null,
      cars: [],
      subscribers: [],
    });
    expect(parseBackup(raw, GARAGE_ID)).toEqual({ ok: false, error: 'unsupported-version' });
  });

  it('rejects a car whose storage id does not match its plate key', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putCar(car('abc123', 'inside'));
    const backup = await buildBackup(storage, GARAGE_ID);
    const mismatched = {
      ...backup,
      cars: [{ ...backup.cars[0], id: 'different-id' }]
    };
    expect(parseBackup(JSON.stringify(mismatched), GARAGE_ID)).toEqual({
      ok: false,
      error: 'not-backup',
    });
  });

  it('rejects malformed profile and timestamp metadata', async () => {
    const storage = createMemoryNotebookStorage();
    const backup = await buildBackup(storage, GARAGE_ID);
    expect(parseBackup(JSON.stringify({ ...backup, profile: 'not-a-profile' }), GARAGE_ID)).toEqual({
      ok: false,
      error: 'not-backup',
    });
    expect(parseBackup(JSON.stringify({ ...backup, createdAt: 'yesterday' }), GARAGE_ID)).toEqual({
      ok: false,
      error: 'not-backup',
    });
  });

  it('accepts a valid event cursor and rejects malformed cursor values', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile({ ...profile, subscribersSyncCursor: 42 });
    const backup = await buildBackup(storage, GARAGE_ID);
    expect(parseBackup(JSON.stringify(backup), GARAGE_ID).ok).toBe(true);

    for (const subscribersSyncCursor of [-1, 1.5, '42']) {
      const result = parseBackup(JSON.stringify({
        ...backup,
        profile: { ...profile, subscribersSyncCursor }
      }), GARAGE_ID);
      expect(result).toEqual({ ok: false, error: 'not-backup' });
    }
  });

  it('rejects a backup missing its shelves', () => {
    const raw = JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      garageId: GARAGE_ID,
      createdAt: 0,
      profile: null,
    });
    expect(parseBackup(raw, GARAGE_ID)).toEqual({ ok: false, error: 'not-backup' });
  });
  it('rejects incomplete profile records', async () => {
    const storage = createMemoryNotebookStorage();
    const backup = await buildBackup(storage, GARAGE_ID);
    const result = parseBackup(JSON.stringify({ ...backup, profile: { exists: true } }), GARAGE_ID);
    expect(result).toEqual({ ok: false, error: 'not-backup' });
  });

  it('rejects malformed car records', async () => {
    const storage = createMemoryNotebookStorage();
    const backup = await buildBackup(storage, GARAGE_ID);
    const malformedCars = [
      { ...car('abc123', 'outside'), exitTime: 'not-a-number' },
      { ...car('abc123', 'inside'), enteredByEntityId: undefined },
    ];
    for (const malformedCar of malformedCars) {
      const result = parseBackup(JSON.stringify({ ...backup, cars: [malformedCar] }), GARAGE_ID);
      expect(result).toEqual({ ok: false, error: 'not-backup' });
    }
  });

  it('rejects negative car timestamps/costs and inconsistent visit states', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putCar(car('abc123', 'outside'));
    const backup = await buildBackup(storage, GARAGE_ID);
    const malformedCars = [
      { ...car('abc123', 'inside'), entryTime: -1 },
      { ...car('abc123', 'outside'), exitTime: -1 },
      { ...car('abc123', 'outside'), totalCost: -1 },
      { ...car('abc123', 'inside'), exitTime: 1766003600000 },
      { ...car('abc123', 'inside'), totalCost: 10 },
      { ...car('abc123', 'outside'), exitTime: null },
      { ...car('abc123', 'outside'), totalCost: null },
      { ...car('abc123', 'outside'), exitTime: 1765999999999 },
    ];
    for (const malformedCar of malformedCars) {
      const result = parseBackup(JSON.stringify({ ...backup, cars: [malformedCar] }), GARAGE_ID);
      expect(result).toEqual({ ok: false, error: 'not-backup' });
    }
  });

  it('accepts an immediate zero-cost checkout', async () => {
    const storage = createMemoryNotebookStorage();
    await storage.putCar({
      ...car('abc123', 'outside'),
      entryTime: 1000,
      exitTime: 1000,
      totalCost: 0,
    });
    const backup = await buildBackup(storage, GARAGE_ID);

    expect(parseBackup(JSON.stringify(backup), GARAGE_ID).ok).toBe(true);
  });

  it('rejects invalid subscriber date ranges', async () => {
    const storage = createMemoryNotebookStorage();
    const backup = await buildBackup(storage, GARAGE_ID);
    const invalidRanges = [
      { startDate: 'not-a-date', endDate: 'not-a-date' },
      { startDate: '2026-02-30', endDate: '2026-03-01' },
      { startDate: '2027-01-01', endDate: '2026-01-01' },
    ];
    for (const dates of invalidRanges) {
      const result = parseBackup(JSON.stringify({ ...backup, subscribers: [{ ...subscriber, ...dates }] }), GARAGE_ID);
      expect(result).toEqual({ ok: false, error: 'not-backup' });
    }
  });
});

describe('restoreBackup', () => {
  it('replaces the phone data with the backup contents', async () => {
    const source = createMemoryNotebookStorage();
    await source.putGarageProfile(profile);
    await source.putCar(car('abc123', 'inside'));
    await source.putCar(car('xyz789', 'outside'));
    await source.replaceSubscribers([subscriber]);
    const backup = await buildBackup(source, GARAGE_ID);
    const raw = JSON.stringify(backup);

    const target = createMemoryNotebookStorage();
    await target.putGarageProfile({ ...profile, hourlyRate: 99 });
    await target.putCar(car('old999', 'inside'));
    await target.replaceSubscribers([{ ...subscriber, id: 'sub-old' }]);

    const parsed = parseBackup(raw, GARAGE_ID);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    await restoreBackup(target, parsed.backup);

    const restoredProfile = await target.getGarageProfile();
    expect(restoredProfile?.hourlyRate).toBe(10);
    expect((await target.listCars()).map((c) => c.plateNumberRaw).sort()).toEqual([
      'abc123',
      'xyz789',
    ]);
    expect(await target.getCar('old999')).toBeNull();
    expect((await target.listSubscribers()).map((s) => s.id)).toEqual(['sub-1']);
    expect((await target.listCarsInside()).map((c) => c.plateNumberRaw)).toEqual(['abc123']);
  });

  it('leaves all data unchanged when atomic replacement fails', async () => {
    const source = createMemoryNotebookStorage();
    await source.putGarageProfile(profile);
    await source.putCar(car('abc123', 'inside'));
    await source.replaceSubscribers([subscriber]);
    const backup = await buildBackup(source, GARAGE_ID);
    backup.profile = { ...profile, hourlyRate: 99 };
    backup.cars = [];
    backup.subscribers = [];

    const target = createMemoryNotebookStorage();
    await target.putGarageProfile({ ...profile, hourlyRate: 77 });
    await target.putCar(car('old999', 'inside'));
    await target.replaceSubscribers([{ ...subscriber, id: 'sub-old' }]);
    const beforeProfile = await target.getGarageProfile();
    const beforeCars = await target.listCars();
    const beforeSubscribers = await target.listSubscribers();
    const failingStorage = {
      ...target,
      replaceNotebook: async () => {
        throw new Error('commit failed');
      },
    } as any;

    await expect(restoreBackup(failingStorage, backup)).rejects.toThrow('commit failed');
    expect(await target.getGarageProfile()).toEqual(beforeProfile);
    expect(await target.listCars()).toEqual(beforeCars);
    expect(await target.listSubscribers()).toEqual(beforeSubscribers);
  });

  it('clears the profile when the backup has no profile', async () => {
    const source = createMemoryNotebookStorage();
    const backup = await buildBackup(source, GARAGE_ID);
    backup.profile = null;
    backup.cars = [];
    backup.subscribers = [];

    const target = createMemoryNotebookStorage();
    await target.putGarageProfile(profile);
    await target.putCar(car('old999', 'inside'));
    await target.replaceSubscribers([subscriber]);

    await restoreBackup(target, backup);

    expect(await target.getGarageProfile()).toBeNull();
    expect(await target.listCars()).toEqual([]);
    expect(await target.listSubscribers()).toEqual([]);
  });
});
