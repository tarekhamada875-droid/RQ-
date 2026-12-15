/**
 * Online moments — the ONLY time a local-first garage phone talks to the
 * server (subscription-package model, owner decision 2026-12-19).
 *
 * One calm pass, in order:
 *   0. FIRST RUN (bootstrap): a garage with no notebook yet gets one seeded
 *      from the server — profile (with the immutable packageEndsAt), then
 *      the flow below.
 *   1. sync the garage's FLAGS + rates + package expiry from the server
 *      (lock/suspend/delete, hourly/overnight prices, packageEndsAt) —
 *      never counts or revenue, the notebook is the truth for those
 *   2. sync the subscriber list (paginated, capped)
 *
 * Rules: never throws, never blocks the UI. A failed step just leaves a
 * note in the summary — the next online moment retries it. No money moves
 * here any more: the garage buys TIME (packages) from the admin, and the
 * phone only ever learns the expiry date.
 */

import { ApiError } from '../api/apiClient';
import { garageService } from '../services/garageService';
import { adminSubscriberService } from '../services/adminSubscriberService';
import { isLocalFirstEnabled } from './flag';
import { getNotebook } from './notebookInstance';
import type { NotebookGarageProfile, NotebookSubscriber } from './types';

const MAX_SUBSCRIBER_PAGES = 20;

export interface OnlineMomentSummary {
  ran: boolean;
  bootstrapped: boolean;
  needsPin: boolean;
  errors: string[];
}

function isAuthError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function packageEndsAtOf(garage: NonNullable<Awaited<ReturnType<typeof garageService.getGarageById>>>): number | null {
  const raw = (garage as { packageEndsAt?: unknown }).packageEndsAt;
  if (raw === null || raw === undefined) return null;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

async function syncGarageFlags(
  garageId: string,
  profile: NotebookGarageProfile
): Promise<{ profile: NotebookGarageProfile; error?: unknown }> {
  try {
    const garage = await garageService.getGarageById(garageId);
    if (garage) {
      profile = {
        ...profile,
        isDeleting: false,
        isLocked: Boolean(garage.isLocked),
        isSuspended: Boolean(garage.isSuspended),
        hourlyRate: Number(garage.hourlyRate) || profile.hourlyRate,
        overnightRate: Number(garage.overnightRate) || profile.overnightRate,
        packageEndsAt: packageEndsAtOf(garage)
      };
    } else {
      profile = { ...profile, isDeleting: true };
    }
    return { profile };
  } catch (err) {
    return { profile, error: err };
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
 * First-run bootstrap: seed the notebook from the server exactly once.
 * The profile carries the package expiry — the ONE money fact the phone
 * keeps. Everything else on the phone is the garage's own history.
 */
async function bootstrapNotebook(garage: NonNullable<Awaited<ReturnType<typeof garageService.getGarageById>>>): Promise<{ errors: string[] }> {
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
    totalVehiclesOut: Number(garage.totalVehiclesOut ?? 0),
    packageEndsAt: packageEndsAtOf(garage)
  };
  await storage.putGarageProfile(profile);

  return { errors };
}

/**
 * One online moment for the garage phone. Safe to call any number of times;
 * each step is idempotent and every failure is captured, never thrown.
 */
export async function runOnlineMoment(garageId: string): Promise<OnlineMomentSummary> {
  const summary: OnlineMomentSummary = { ran: false, bootstrapped: false, needsPin: false, errors: [] };
  if (!isLocalFirstEnabled() || !garageId) return summary;

  const storage = await getNotebook();
  let profile = await storage.getGarageProfile();

  if (!profile?.exists) {
    let seedGarage: Awaited<ReturnType<typeof garageService.getGarageById>> = null;
    let seedError: unknown = null;
    try {
      seedGarage = await garageService.getGarageById(garageId);
    } catch (err) {
      seedError = err;
    }
    if (!seedGarage) {
      if (seedError && isAuthError(seedError)) summary.needsPin = true;
      return summary;
    }
    const boot = await bootstrapNotebook(seedGarage);
    summary.errors.push(...boot.errors);
    summary.bootstrapped = true;
    profile = await storage.getGarageProfile();
  }

  if (!profile?.exists) return summary;
  summary.ran = true;

  try {
    const { profile: synced, error } = await syncGarageFlags(garageId, profile);
    if (error) {
      if (isAuthError(error)) summary.needsPin = true;
      else summary.errors.push(`flags: ${errText(error)}`);
    }
    await storage.putGarageProfile(synced);

    const subs = await syncSubscribers(garageId);
    if (subs.error) {
      if (isAuthError(subs.error)) summary.needsPin = true;
      else summary.errors.push(`subscribers: ${errText(subs.error)}`);
    }
  } catch (err) {
    summary.errors.push(`sync: ${errText(err)}`);
  }

  return summary;
}
