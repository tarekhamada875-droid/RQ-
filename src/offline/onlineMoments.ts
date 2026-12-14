/**
 * Online moments — the ONLY time a local-first garage phone talks to the
 * bank (owner plan: "the phone sleeps; when it needs money, it wakes up").
 *
 * One calm pass, in order:
 *   0. FIRST RUN (bootstrap): a credit garage with no notebook yet gets one
 *      seeded from the bank — profile, cars currently inside (so pre-flip
 *      cars stay check-outable), subscribers — then the flow below cuts its
 *      first box. Monthly-subscription garages never bootstrap: they have
 *      no chips, so they keep today's online-only flow.
 *   1. settle the active box if chips were burned offline (money goes home)
 *   2. sync the garage's FLAGS + rates from the bank (lock/suspend/delete,
 *      hourly/overnight prices) — never counts or revenue, the notebook
 *      is the truth for those
 *   3. sync the subscriber list (paginated, capped)
 *   4. cut a fresh box if the wallet has credits and no box is active
 *
 * Rules: never throws, never blocks the UI. A failed step just leaves a
 * note in the summary — the next online moment retries it.
 */

import { ApiError } from '../api/apiClient';
import { garageService } from '../services/garageService';
import { adminSubscriberService } from '../services/adminSubscriberService';
import { vehicleService } from '../services/vehicleService';
import { isLocalFirstEnabled, isPrepaidGarage } from './flag';
import { getNotebook } from './notebookInstance';
import { cutChipBox, settleChipBox } from './boxService';
import type { Garage } from '../types';
import type { NotebookCarRecord, NotebookGarageProfile, NotebookSubscriber } from './types';

const MAX_SUBSCRIBER_PAGES = 20;

export interface OnlineMomentSummary {
  ran: boolean;
  bootstrapped: boolean;
  settled: boolean;
  cut: boolean;
  needsPin: boolean;
  errors: string[];
}

function isAuthError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toMillis(value: Garage['createdAt']): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' || typeof value === 'object') {
    if (value && typeof value === 'object' && 'toDate' in value) return value.toDate().getTime();
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

async function syncGarageFlags(
  garageId: string,
  profile: NotebookGarageProfile
): Promise<{
  garage: Awaited<ReturnType<typeof garageService.getGarageById>>;
  profile: NotebookGarageProfile;
  error?: unknown;
}> {
  try {
    const garage = await garageService.getGarageById(garageId);
    if (garage) {
      profile = {
        ...profile,
        isDeleting: false,
        isLocked: Boolean(garage.isLocked),
        isSuspended: Boolean(garage.isSuspended),
        hourlyRate: Number(garage.hourlyRate) || profile.hourlyRate,
        overnightRate: Number(garage.overnightRate) || profile.overnightRate
      };
    } else {
      profile = { ...profile, isDeleting: true };
    }
    return { garage, profile };
  } catch (err) {
    return { garage: null, profile, error: err };
  }
}

async function syncSubscribers(garageId: string): Promise<{ count: number; error?: unknown }> {
  const all: NotebookSubscriber[] = [];
  try {
    let cursor: string | null = null;
    let hasMore = true;
    while (hasMore && all.length < MAX_SUBSCRIBER_PAGES * 50) {
      const page = await adminSubscriberService.getMoreSubscribers(garageId, cursor);
      for (const s of page.subscribers) {
        all.push({
          id: s.id,
          plateNumber: s.plateNumber,
          plateNumberRaw: s.plateNumberRaw,
          name: s.ownerName,
          startDate: s.startDate,
          endDate: s.endDate
        });
      }
      cursor = page.lastDoc;
      hasMore = page.hasMore && Boolean(cursor);
      if (cursor === null) hasMore = false;
    }
    const storage = await getNotebook();
    await storage.replaceSubscribers(all);
    return { count: all.length };
  } catch (err) {
    if (all.length > 0) {
      const storage = await getNotebook();
      await storage.replaceSubscribers(all);
    }
    return { count: all.length, error: err };
  }
}

/**
 * First-run bootstrap: seed the notebook from the bank exactly once.
 * Cars currently inside are imported with their REAL entrant identity, so
 * the delete rule and check-out work on them from the phone. Imported cars
 * carry chipSeq null — their credit was already deducted on the server
 * before the first box was cut, so no chip is burned for them.
 */
async function bootstrapNotebook(garageId: string, garage: Garage): Promise<{ errors: string[] }> {
  const errors: string[] = [];
  const storage = await getNotebook();

  const profile: NotebookGarageProfile = {
    exists: true,
    isDeleting: false,
    isLocked: Boolean(garage.isLocked),
    isSuspended: Boolean(garage.isSuspended),
    hourlyRate: Number(garage.hourlyRate) || 0,
    overnightRate: Number(garage.overnightRate) || 0,
    todayCount: Number(garage.todayCount ?? 0),
    lastTransactionDate: typeof garage.lastTransactionDate === 'string' ? garage.lastTransactionDate : null,
    todayRevenue: Number(garage.todayRevenue ?? 0),
    totalRevenue: Number(garage.totalRevenue ?? 0),
    totalVehiclesOut: Number(garage.totalVehiclesOut ?? 0)
  };
  await storage.putGarageProfile(profile);

  try {
    const inside = await vehicleService.getInsideVehicles(garageId);
    for (const v of inside) {
      const raw = v.plateNumberRaw || v.plateNumber;
      if (!raw || v.status !== 'inside') continue;
      const car: NotebookCarRecord = {
        id: raw,
        plateNumber: v.plateNumber,
        plateNumberRaw: raw,
        type: v.type,
        status: 'inside',
        isSubscriber: Boolean(v.isSubscriber),
        entryTime: toMillis(v.entryTime),
        exitTime: null,
        totalCost: typeof v.totalCost === 'number' ? v.totalCost : null,
        enteredByUid: v.staffId || garageId,
        enteredByEntityId: v.enteredByEntityId || garageId,
        enteredByRole: v.enteredByRole || 'garage',
        enteredByName: v.staffName || '',
        chipSeq: null
      };
      await storage.putCar(car);
    }
  } catch (err) {
    errors.push(`insideCars: ${errText(err)}`);
  }

  return { errors };
}

/**
 * One online moment for the garage phone. Safe to call any number of times;
 * each step is idempotent and every failure is captured, never thrown.
 */
export async function runOnlineMoment(garageId: string): Promise<OnlineMomentSummary> {
  const summary: OnlineMomentSummary = { ran: false, bootstrapped: false, settled: false, cut: false, needsPin: false, errors: [] };
  if (!isLocalFirstEnabled() || !garageId) return summary;

  const storage = await getNotebook();
  let profile = await storage.getGarageProfile();

  if (!profile?.exists) {
    // First run: only credit garages bootstrap. A subscription garage has
    // no chips to cut, so it stays entirely on the server flow.
    let seedGarage: Garage | null = null;
    let seedError: unknown = null;
    try {
      seedGarage = await garageService.getGarageById(garageId);
    } catch (err) {
      seedError = err;
    }
    if (!seedGarage || !isPrepaidGarage(seedGarage)) {
      if (seedError && isAuthError(seedError)) summary.needsPin = true;
      return summary;
    }
    const boot = await bootstrapNotebook(garageId, seedGarage);
    summary.errors.push(...boot.errors);
    summary.bootstrapped = true;
    profile = await storage.getGarageProfile();
  }

  if (!profile?.exists) return summary;
  summary.ran = true;

  try {
    const box = await storage.getBox();
    if (box && box.burnedSeqs.length > 0) {
      const settled = await settleChipBox(storage);
      if (settled.ok) {
        summary.settled = true;
      } else if (isAuthError(settled.error)) {
        summary.needsPin = true;
      } else {
        summary.errors.push(`settle: ${errText(settled.error)}`);
      }
    }
  } catch (err) {
    summary.errors.push(`settle: ${errText(err)}`);
  }

  try {
    const { garage, profile: synced, error } = await syncGarageFlags(garageId, profile);
    if (error) {
      if (isAuthError(error)) summary.needsPin = true;
      else summary.errors.push(`flags: ${errText(error)}`);
    }
    await storage.putGarageProfile(synced);

    if (garage) {
      const subs = await syncSubscribers(garageId);
      if (subs.error) {
        if (isAuthError(subs.error)) summary.needsPin = true;
        else summary.errors.push(`subscribers: ${errText(subs.error)}`);
      }

      const activeBox = await storage.getBox();
      const wallet = Number(garage.credits ?? 0);
      if (!activeBox && wallet > 0) {
        const cut = await cutChipBox(storage);
        if (cut.ok) {
          summary.cut = true;
        } else if (isAuthError(cut.error)) {
          summary.needsPin = true;
        } else {
          summary.errors.push(`cut: ${errText(cut.error)}`);
        }
      }
    }
  } catch (err) {
    summary.errors.push(`sync: ${errText(err)}`);
  }

  return summary;
}
