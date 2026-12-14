/**
 * Notebook engine tests (local-first Phase 3) — the local check-in/out
 * brain must answer EXACTLY like the server doors, because it runs the
 * same shared/domain rule modules. These tests pin the owner's rules:
 *   - one chip burned per paid entry; box empty = entry refused
 *   - active monthly subscribers are REFUSED at check-in (owner decision
 *     1B — never free, never recorded); expired subscriber plates re-enter
 *     as regular paid cars
 *   - already-inside refusal, new-Cairo-day counter reset
 *   - check-out prices from the stamped garage rates, keeps the visit as
 *     history (notebook-private), updates counters like the server door
 *   - deletion: entrant-only (entityId + role), any age, chip never refunded
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryNotebookStorage } from './memoryStorage';
import { notebookCheckIn, notebookCheckOut, notebookDeleteCar } from './engine';
import type { NotebookGarageProfile, NotebookStorage } from './types';

const actor = { uid: 'garage-uid-1', role: 'garage', entityId: 'garage-1', staffName: ' Garage Manager' };
const today = '2026-12-14';
const now = new Date('2026-12-14T10:00:00Z').getTime();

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
    todayCount: 0,
    lastTransactionDate: null,
    todayRevenue: 0,
    totalRevenue: 0,
    totalVehiclesOut: 0,
    ...overrides
  };
  await storage.putGarageProfile(profile);
  return profile;
}

async function seedBox(storage: NotebookStorage, chips: number, burnedSeqs: number[] = []): Promise<void> {
  await storage.putBox({
    boxId: 'box_test',
    token: 'a.b',
    chips,
    deviceId: 'device-1',
    issuedAt: now,
    burnedSeqs,
    burnedPlates: Object.fromEntries(burnedSeqs.map((seq) => [seq, `plate-${seq}`]))
  });
}

const checkIn = (storage: NotebookStorage, plateRaw: string, plate = plateRaw) =>
  notebookCheckIn(storage, { plateRaw, plateNumber: plate, type: 'hourly', today, actor, now });

describe('notebook engine — check-in', () => {
  let storage: NotebookStorage;
  beforeEach(() => {
    storage = createMemoryNotebookStorage();
  });

  it('burns exactly one chip per paid entry and tracks the remaining chips', async () => {
    await seedProfile(storage);
    await seedBox(storage, 10);

    const first = await checkIn(storage, 'ABC123');
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.chipSeq).toBe(1);
      expect(first.chipsRemaining).toBe(9);
      expect(first.car.status).toBe('inside');
      expect(first.car.isSubscriber).toBe(false);
    }
    const second = await checkIn(storage, 'XYZ789');
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.chipSeq).toBe(2);

    const box = await storage.getBox();
    expect(box?.burnedSeqs).toEqual([1, 2]);
  });

  it('refuses entry when the box is missing or spent down to zero (owner rule: block new cars)', async () => {
    await seedProfile(storage);
    await seedBox(storage, 1, [1]);

    const noBox = await checkIn(storage, 'ABC123');
    expect(noBox).toEqual({ ok: false, error: 'BOX_EMPTY' });
    expect(await storage.getCar('ABC123')).toBeNull();

    await seedBox(storage, 5, [1, 2, 3, 4, 5]);
    const spent = await checkIn(storage, 'XYZ789');
    expect(spent).toEqual({ ok: false, error: 'BOX_EMPTY' });
    expect(await storage.getCar('XYZ789')).toBeNull();
  });

  it('refuses an ACTIVE monthly subscriber plate (owner decision 1B — refused, never free, never recorded)', async () => {
    await seedProfile(storage);
    await seedBox(storage, 10);
    await storage.replaceSubscribers([
      { id: 'sub-1', plateNumber: 'SUB 12', plateNumberRaw: 'SUB12', startDate: '2026-12-01', endDate: '2026-12-31' }
    ]);

    const result = await checkIn(storage, 'SUB12', 'SUB 12');
    expect(result).toEqual({ ok: false, error: 'MONTHLY_SUBSCRIBER_NOT_CHECKED_IN' });
    expect(await storage.getCar('SUB12')).toBeNull();
    const box = await storage.getBox();
    expect(box?.burnedSeqs).toEqual([]);
  });

  it('treats an EXPIRED subscriber plate as a regular paid car', async () => {
    await seedProfile(storage);
    await seedBox(storage, 10);
    await storage.replaceSubscribers([
      { id: 'sub-2', plateNumber: 'OLD 44', plateNumberRaw: 'OLD44', startDate: '2026-11-01', endDate: '2026-11-30' }
    ]);

    const result = await checkIn(storage, 'OLD44', 'OLD 44');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.chipSeq).toBe(1);
      expect(result.car.isSubscriber).toBe(false);
    }
  });

  it('refuses a plate that is already inside and resets the daily counter on a new Cairo day', async () => {
    await seedProfile(storage);
    await seedBox(storage, 10);

    await checkIn(storage, 'ABC123');
    const again = await checkIn(storage, 'ABC123');
    expect(again).toEqual({ ok: false, error: 'VEHICLE_ALREADY_INSIDE' });

    let profile = await storage.getGarageProfile();
    expect(profile?.todayCount).toBe(1);

    const nextDay = '2026-12-15';
    const nextDayResult = await notebookCheckIn(storage, {
      plateRaw: 'DEF456', plateNumber: 'DEF 456', type: 'hourly', today: nextDay, actor, now: now + 86_400_000
    });
    expect(nextDayResult.ok).toBe(true);
    if (nextDayResult.ok) expect(nextDayResult.isNewDay).toBe(true);
    profile = await storage.getGarageProfile();
    expect(profile?.todayCount).toBe(1);
  });

  it('refuses everything when the garage is locked, suspended, or deleting', async () => {
    await seedBox(storage, 10);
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
    await seedBox(storage, 10);
    await checkIn(storage, 'ABC123');

    const later = now + 3 * 60 * 60 * 1000;
    const result = await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: later });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.cost).toBe(60);
      expect(result.car.status).toBe('outside');
      expect(result.car.totalCost).toBe(60);
      expect(result.car.chipSeq).toBe(1);
    }
    const box = await storage.getBox();
    expect(box?.burnedSeqs).toEqual([1]);
  });

  it('refuses an unknown or already-outside plate', async () => {
    await seedProfile(storage);
    expect(await notebookCheckOut(storage, { plateRaw: 'GHOST1', today, actor, now }))
      .toEqual({ ok: false, error: 'VEHICLE_NOT_FOUND' });

    await seedBox(storage, 10);
    await checkIn(storage, 'ABC123');
    await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: now + 60 * 60 * 1000 });
    expect(await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: now + 2 * 60 * 60 * 1000 }))
      .toEqual({ ok: false, error: 'VEHICLE_ALREADY_OUTSIDE' });
  });

  it('allows re-entry after a finished visit (an outside record is a fresh visit, never a blocked one)', async () => {
    await seedProfile(storage);
    await seedBox(storage, 10);
    await checkIn(storage, 'ABC123');
    await notebookCheckOut(storage, { plateRaw: 'ABC123', today, actor, now: now + 60 * 60 * 1000 });

    const reEntry = await checkIn(storage, 'ABC123');
    expect(reEntry.ok).toBe(true);
    if (reEntry.ok) expect(reEntry.chipSeq).toBe(2);
  });
});

describe('notebook engine — delete (entrant-only rule)', () => {
  let storage: NotebookStorage;
  beforeEach(() => {
    storage = createMemoryNotebookStorage();
  });

  it('deletes at any age by the entrant account, unwinds the counter only for today entries, and never refunds the chip', async () => {
    await seedProfile(storage);
    await seedBox(storage, 10);
    await checkIn(storage, 'ABC123');

    const result = await notebookDeleteCar(storage, { plateRaw: 'ABC123', actor, today, now });
    expect(result).toEqual({ ok: true });
    expect(await storage.getCar('ABC123')).toBeNull();
    const box = await storage.getBox();
    expect(box?.burnedSeqs).toEqual([1]);
    const profile = await storage.getGarageProfile();
    expect(profile?.todayCount).toBe(0);
  });

  it('refuses a different account (entityId + role guard, same as the server door)', async () => {
    await seedProfile(storage);
    await seedBox(storage, 10);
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
