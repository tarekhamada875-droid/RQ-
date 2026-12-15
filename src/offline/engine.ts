/**
 * The notebook engine — the garage phone's local check-in/out brain
 * (local-first Phase 3, hidden behind a feature flag until Phase 4).
 *
 * It runs the ONE canonical car rules from shared/domain (the exact modules
 * the server doors run — Phase 1 made that possible), spends the chip box,
 * and keeps the garage's private history. It never touches the network.
 *
 * Money rule: a subscriber-authoritative entry is free (no chip burned) —
 * identical to the server door, which skips the debit for monthly
 * subscribers. Every other entry burns one chip; with no active box or an
 * empty one the engine refuses the entry (BOX_EMPTY) — the owner's
 * "block new cars when credits finish" rule.
 */

import { decideVehicleCheckIn } from '../../shared/domain/vehicleCheckIn';
import { decideVehicleCheckOut } from '../../shared/domain/vehicleCheckOut';
import { calculateVehicleCost } from '../../shared/domain/vehicleCost';
import { getCairoDateKey } from '../../server/projections';
import type {
  NotebookActor,
  NotebookCarRecord,
  NotebookCheckInOutcome,
  NotebookCheckOutOutcome,
  NotebookDeleteOutcome,
  NotebookStorage,
  NotebookSubscriber
} from './types';
import { notifyNotebookChanged } from './notebookEvents';

function isSubscriberAuthoritative(subscriber: NotebookSubscriber | null, today: string): boolean {
  if (!subscriber) return false;
  return Boolean(subscriber.startDate && subscriber.endDate && today >= subscriber.startDate && today <= subscriber.endDate);
}

function findSubscriberByPlate(
  subscribers: NotebookSubscriber[],
  plateRaw: string,
  plateNumber: string
): NotebookSubscriber | null {
  const byRaw = subscribers.find((subscriber) => subscriber.plateNumberRaw === plateRaw);
  if (byRaw) return byRaw;
  return subscribers.find((subscriber) => subscriber.plateNumber === plateNumber) ?? null;
}

export interface NotebookCheckInInput {
  readonly plateNumber: string;
  readonly plateRaw: string;
  readonly type: string;
  readonly today: string;
  readonly actor: NotebookActor;
  readonly now: number;
}

export async function notebookCheckIn(
  storage: NotebookStorage,
  input: NotebookCheckInInput
): Promise<NotebookCheckInOutcome> {
  const profile = await storage.getGarageProfile();
  if (!profile) return { ok: false, error: 'GARAGE_NOT_FOUND' };

  const subscribers = await storage.listSubscribers();
  const subscriber = findSubscriberByPlate(subscribers, input.plateRaw, input.plateNumber);
  const subscriberAuthoritative = isSubscriberAuthoritative(subscriber, input.today);

  const existingCar = await storage.getCar(input.plateRaw);
  const decision = decideVehicleCheckIn(
    { today: input.today },
    {
      exists: true,
      isDeleting: profile.isDeleting,
      isLocked: profile.isLocked,
      isSuspended: profile.isSuspended,
      isSubscriberAuthoritative: subscriberAuthoritative,
      lastTransactionDate: profile.lastTransactionDate ?? undefined
    },
    { exists: existingCar !== null, status: existingCar?.status }
  );
  if (decision.ok === false) return { ok: false, error: decision.error };
  const { isNewDay } = decision.value;

  let chipSeq: number | null = null;
  let chipsRemaining: number | null = null;
  // Reaching this line means the plate is NOT an active monthly subscriber
  // (that decision above already refused those with
  // MONTHLY_SUBSCRIBER_NOT_CHECKED_IN — owner decision 1B, subscriber
  // check-in is refused, never free). Every accepted entry burns one chip.
  let box = await storage.getBox();
  if (!box || box.chips - box.burnedSeqs.length <= 0) {
    return { ok: false, error: 'BOX_EMPTY' };
  }
  chipSeq = box.burnedSeqs.length + 1;
  box = {
    ...box,
    burnedSeqs: [...box.burnedSeqs, chipSeq],
    burnedPlates: { ...box.burnedPlates, [chipSeq]: input.plateRaw }
  };
  chipsRemaining = box.chips - box.burnedSeqs.length;
  await storage.putBox(box);
  notifyNotebookChanged();

  const car: NotebookCarRecord = {
    id: input.plateRaw,
    plateNumber: input.plateNumber,
    plateNumberRaw: input.plateRaw,
    type: input.type,
    status: 'inside',
    isSubscriber: false,
    entryTime: input.now,
    exitTime: null,
    totalCost: null,
    enteredByUid: input.actor.uid,
    enteredByEntityId: input.actor.entityId,
    enteredByRole: input.actor.role,
    enteredByName: input.actor.staffName,
    chipSeq
  };
  await storage.putCar(car);

  await storage.putGarageProfile({
    ...profile,
    todayCount: isNewDay ? 1 : profile.todayCount + 1,
    lastTransactionDate: input.today
  });

  return { ok: true, car, chipSeq, chipsRemaining, isNewDay };
}

export interface NotebookCheckOutInput {
  readonly plateRaw: string;
  readonly today: string;
  readonly actor: NotebookActor;
  readonly now: number;
}

export async function notebookCheckOut(
  storage: NotebookStorage,
  input: NotebookCheckOutInput
): Promise<NotebookCheckOutOutcome> {
  const profile = await storage.getGarageProfile();
  if (!profile) return { ok: false, error: 'GARAGE_NOT_FOUND' };

  const car = await storage.getCar(input.plateRaw);
  const preflight = decideVehicleCheckOut(
    { today: input.today, cost: 0 },
    { exists: true, isDeleting: profile.isDeleting, lastTransactionDate: profile.lastTransactionDate ?? undefined },
    { exists: car !== null, status: car?.status }
  );
  if (preflight.ok === false) return { ok: false, error: preflight.error };

  const cost = calculateVehicleCost(car as unknown as Parameters<typeof calculateVehicleCost>[0], {
    hourlyRate: profile.hourlyRate,
    overnightRate: profile.overnightRate
  }, input.now);
  const decision = decideVehicleCheckOut(
    { today: input.today, cost },
    { exists: true, isDeleting: profile.isDeleting, lastTransactionDate: profile.lastTransactionDate ?? undefined },
    { exists: car !== null, status: car?.status }
  );
  if (decision.ok === false) return { ok: false, error: decision.error };

  const checkedOut: NotebookCarRecord = {
    ...(car as NotebookCarRecord),
    status: 'outside',
    exitTime: input.now,
    totalCost: decision.value.cost
  };
  await storage.putCar(checkedOut);

  await storage.putGarageProfile({
    ...profile,
    todayCount: decision.value.isNewDay ? 0 : profile.todayCount,
    todayRevenue: decision.value.isNewDay ? decision.value.cost : (profile.todayRevenue ?? 0) + decision.value.cost,
    totalRevenue: (profile.totalRevenue ?? 0) + decision.value.cost,
    totalVehiclesOut: (profile.totalVehiclesOut ?? 0) + 1,
    lastTransactionDate: input.today
  });

  return { ok: true, car: checkedOut, cost: decision.value.cost };
}

export interface NotebookDeleteCarInput {
  readonly plateRaw: string;
  readonly actor: NotebookActor;
  readonly today: string;
  readonly now: number;
}

/**
 * The car-deletion rule, moved verbatim from the retired server route
 * (owner decision 2026-12-05): deletable at ANY age, ONLY by the account
 * that entered the car (entityId + role, same guard as the server door),
 * no daily cap, and the burned chip is NEVER returned. The visit is erased
 * as if the car never existed; the daily counter unwinds only when the
 * entry happened today, exactly like the server door.
 */
export async function notebookDeleteCar(
  storage: NotebookStorage,
  input: NotebookDeleteCarInput
): Promise<NotebookDeleteOutcome> {
  const car = await storage.getCar(input.plateRaw);
  if (!car) return { ok: false, error: 'VEHICLE_NOT_FOUND' };
  if (
    !input.actor.entityId ||
    car.enteredByEntityId !== input.actor.entityId ||
    car.enteredByRole !== input.actor.role
  ) {
    return { ok: false, error: 'CORRECTION_FORBIDDEN' };
  }
  await storage.deleteCar(input.plateRaw);

  const profile = await storage.getGarageProfile();
  if (profile) {
    const entryMs = car.entryTime;
    const enteredToday = Number.isFinite(entryMs) && cairoTodayOf(entryMs) === input.today;
    await storage.putGarageProfile({
      ...profile,
      todayCount: enteredToday ? Math.max(0, profile.todayCount - 1) : profile.todayCount
    });
  }
  return { ok: true };
}

function cairoTodayOf(entryMs: number): string {
  return getCairoDateKey(new Date(entryMs));
}
