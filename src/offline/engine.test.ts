/**
 * Notebook engine tests (local-first Phase 3, package model) — the local
 * check-in/out brain must answer EXACTLY like the server doors, because it
 * runs the same shared/domain rule modules. These tests pin the owner's
 * rules:
 *   - the phone holds ONLY the immutable package expiry date; a check-in
 *     after it is refused (PACKAGE_EXPIRED), check-outs always work
 *   - active monthly subscribers are IGNORED at check-in (owner decision:
 *     subscription and vehicle tracking are separate systems — no entry,
 *     no record, no charge); expired subscriber plates re-enter as regular
 *     paid cars
 *   - already-inside refusal, new-Cairo-day counter reset
 *   - check-out prices from the stamped garage rates, keeps the visit as
 *     history (notebook-private), updates counters like the server door
 *   - deletion: entrant-only (entityId + role), any age
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { notebookCheckIn, notebookCheckOut, notebookDeleteCar } from './engine';
import type { NotebookGarageProfile, NotebookStorage } from './types';

const actor = { uid: 'garage-uid-1', role: 'garage', entityId: 'garage-1', staffName: ' Garage Manager' };
const today = '2026-12-14';
const now = new Date('2026-12-14T10:00:00Z').getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

async function seedProfile(
  storage: NotebookStorage,
  overrides: Partial<NotebookGarageProfile> = {}
): Promise<NotebookGarageProfile> {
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
    packageEndsAt: now + 30 * DAY_MS,
    subscribersSyncedAt: null,
    ...overrides
  };
  await storage.putGarageProfile(profile);
  return profile;
}

const checkIn = (storage: NotebookStorage, plateRaw: string, plate = plateRaw) =>
  notebookCheckIn(storage, { plateRaw, plateNumber: plate, type: 'hourly', today, actor, now });

describe('notebook engine — check-in', () => {
  let storage: NotebookStorage;
  beforeEach(() => {
    storage = createMemoryNotebookStorage();
  });

  it('admits a paid entry while the package is active', async () => {
    await seedProfile(storage);

    const first = await checkIn(storage, 'ABC123');
    expect(first.ok).toBe(true);
    if (first.ok && 'car' in first) {
      expect(first.car.status).toBe('inside');
      expect(first.car.isSubscriber).toBe(false);
    }
    const second = await checkIn(storage, 'XYZ789');
    expect(second.ok).toBe(true);
  });

  it('refuses entry once the package has expired, and also when no expiry is stamped (owner rule: block new cars)', async () => {
    await seedProfile(storage, { packageEndsAt: now - DAY_MS });
    const expired = await checkIn(storage, 'ABC123');
    expect(expired).toEqual({ ok: false, error: 'PACKAGE_EXPIRED' });
    expect(await storage.getCar('ABC123')).toBeNull();

    await seedProfile(storage, { packageEndsAt: null });
    const neverStamped = await checkIn(storage, 'XYZ789');
    expect(neverStamped).toEqual({ ok: false, error: 'PACKAGE_EXPIRED' });
    expect(await storage.getCar('XYZ789')).toBeNull();
  });

  it('ignores an ACTIVE monthly subscriber plate (owner decision: subscriptions are separate from vehicle tracking)', async () => {
    const profile = await seedProfile(storage);
    await storage.replaceSubscribers([
      { id: 'sub-1', plateNumber: 'SUB 12', plateNumberRaw: 'SUB12', startDate: '2026-12-01', endDate: '2026-12-31' }
    ]);

    const result = await checkIn(storage, 'SUB12', 'SUB 12');
    expect(result).toEqual({ ok: true, ignored: true });
    expect(await storage.getCar('SUB12')).toBeNull();
    expect(await storage.getGarageProfile()).toEqual(profile);
  });

  it('keeps an active monthly subscriber independent of an expired RQ package', async () => {
    await seedProfile(storage, { packageEndsAt: now - DAY_MS });
    await storage.replaceSubscribers([
      { id: 'sub-expired-rq', garageId: 'garage-1', plateNumber: 'SUB 12', plateNumberRaw: 'SUB12', startDate: '2026-12-01', endDate: '2026-12-31' }
    ]);

    const result = await checkIn(storage, 'SUB12', 'SUB 12');
    expect(result).toEqual({ ok: true, ignored: true });
    expect(await storage.getCar('SUB12')).toBeNull();
  });

  it('treats an EXPIRED subscriber plate as a regular paid car', async () => {
    await seedProfile(storage);
    await storage.replaceSubscribers([
      { id: 'sub-2', plateNumber: 'OLD 44', plateNumberRaw: 'OLD44', startDate: '2026-11-01', endDate: '2026-11-30' }
    ]);

    const result = await checkIn(storage, 'OLD44', 'OLD 44');
    expect(result.ok).toBe(true);
    if (result.ok && 'car' in result) {
      expect(result.car.isSubscriber).toBe(false);
    }
  });

  it('refuses a plate that is already inside, and accepts the same plate on a new Cairo day', async () => {
    await seedProfile(storage);

    await checkIn(storage, 'ABC123');
    const again = await checkIn(storage, 'ABC123');
    expect(again).toEqual({ ok: false, error: 'VEHICLE_ALREADY_INSIDE' });

    const nextDay = '2026-12-15';
    const nextDayResult = await notebookCheckIn(storage, {
      plateRaw: 'DEF456', plateNumber: 'DEF 456', type: 'hourly', today: nextDay, actor, now: now + DAY_MS
    });
    expect(nextDayResult.ok).toBe(true);
  });

  it('refuses everything when the garage is locked, suspended, or deleting', async () => {
    await seedProfile(storage, { isLocked: true });
    expect(await checkIn(storage, 'ABC123')).toEqual({ ok: false, error: 'GARAGE_CHECK_IN_LOCKED' });

    await seedProfile(storage, { isSuspended: true });
    expect(await checkIn(storage, 'ABC123')).toEqual({ ok: false, error: 'GARAGE_CHECK_IN_LOCKED' });

    await seedProfile(storage, { isDeleting: true });
    expect(await checkIn(storage, 'ABC123')).toEqual({ ok: false, error: 'GARAGE_DELETION_IN_PROGRESS' });
  });
});

describe('notebook engine — check-out', () => {
  let storage: NotebookStorage;
  beforeEach(() => {
    storage = createMemoryNotebookStorage();
  });

  it('prices from the stamped garage rates and keeps the visit as notebook history', async () => {
    await seedProfile(storage);
    await checkIn(storage, 'ABC123');

    const later = now + 3 * 60 * 60 * 1000;
    const result = await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: later });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.cost).toBe(60);
      expect(result.car.status).toBe('outside');
      expect(result.car.totalCost).toBe(60);
    }
    const profile = await storage.getGarageProfile();
    expect(profile?.totalRevenue).toBe(60);
    expect(profile?.totalVehiclesOut).toBe(1);
  });

  it('ALLOWS check-out even after the package has expired (owner rule: cars already inside must always get out)', async () => {
    await seedProfile(storage);
    await checkIn(storage, 'ABC123');

    await seedProfile(storage, { packageEndsAt: now - DAY_MS });
    const result = await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: now + 60 * 60 * 1000 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.car.status).toBe('outside');
  });

  it('refuses an unknown or already-outside plate', async () => {
    await seedProfile(storage);
    expect(await notebookCheckOut(storage, { plateRaw: 'GHOST1', today, actor, now }))
      .toEqual({ ok: false, error: 'VEHICLE_NOT_FOUND' });

    await checkIn(storage, 'ABC123');
    await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: now + 60 * 60 * 1000 });
    expect(await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: now + 2 * 60 * 60 * 1000 }))
      .toEqual({ ok: false, error: 'VEHICLE_ALREADY_OUTSIDE' });
  });

  it('allows re-entry after a finished visit (an outside record is a fresh visit, never a blocked one)', async () => {
    await seedProfile(storage);
    await checkIn(storage, 'ABC123');
    await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: now + 60 * 60 * 1000 });

    const reEntry = await checkIn(storage, 'ABC123');
    expect(reEntry.ok).toBe(true);
  });
});

describe('notebook engine — delete (entrant-only rule)', () => {
  let storage: NotebookStorage;
  beforeEach(() => {
    storage = createMemoryNotebookStorage();
  });

  it('deletes at any age by the entrant account', async () => {
    await seedProfile(storage);
    await checkIn(storage, 'ABC123');

    const result = await notebookDeleteCar(storage, { plateRaw: 'ABC123', actor, today, now });
    expect(result).toEqual({ ok: true });
    expect(await storage.getCar('ABC123')).toBeNull();
  });

  it('reverses checkout counters when deleting an outside visit', async () => {
    await seedProfile(storage);
    await checkIn(storage, 'ABC123');
    const later = now + 3 * 60 * 60 * 1000;
    await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: later });

    const result = await notebookDeleteCar(storage, { plateRaw: 'ABC123', actor, today, now: later });

    expect(result).toEqual({ ok: true });
    const profile = await storage.getGarageProfile();
    expect(profile?.totalRevenue).toBe(0);
    expect(profile?.totalVehiclesOut).toBe(0);
  });

  it('refuses a different account (entityId + role guard, same as the server door)', async () => {
    await seedProfile(storage);
    await checkIn(storage, 'ABC123');

    const stranger = { uid: 'other-uid', role: 'garage', entityId: 'garage-other', staffName: 'Other' };
    const result = await notebookDeleteCar(storage, { plateRaw: 'ABC123', actor: stranger, today, now });
    expect(result).toEqual({ ok: false, error: 'CORRECTION_FORBIDDEN' });
    expect(await storage.getCar('ABC123')).not.toBeNull();
  });

  it('refuses deleting an unknown plate', async () => {
    await seedProfile(storage);
    expect(await notebookDeleteCar(storage, { plateRaw: 'GHOST1', actor, today, now }))
      .toEqual({ ok: false, error: 'VEHICLE_NOT_FOUND' });
  });
});
