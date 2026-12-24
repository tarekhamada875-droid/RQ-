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
 *   2. sync the subscriber list through the event-cursor delta feed. The
 *      phone persists the cursor and applies upserts and deleted ids in
 *      database event order. Legacy watermarks and reconciliation failures
 *      trigger a full replace; the first-ever sync starts at zero with no cap.
 *
 * Rules: never throws, never blocks the UI. A failed step just leaves a
 * note in the summary — the next online moment retries it. No money moves
 * here any more: the garage buys TIME (packages) from the admin, and the
 * phone only ever learns the expiry date.
 */

import { ApiError } from '../api/apiClient';
import { garageService } from '../services/garageService';
import { getSubscribersDelta } from '../services/adminSubscriberService';
import { getNotebook } from './notebookInstance';
import { markNotebookBootstrapped } from './storageHealth';
import type { NotebookGarageProfile, NotebookSubscriber } from './types';
import { normalizeGarageRate } from '../../shared/domain/garageRates';

export interface OnlineMomentSummary {
  ran: boolean;
  bootstrapped: boolean;
  needsPin: boolean;
  errors: string[];
}

function subscriberFromDoc(subscriber: {
  id: string;
  plateNumber?: string | null;
  plateNumberRaw?: string | null;
  ownerName?: string | null;
  startDate?: string | null;
  endDate?: string | null;
}): NotebookSubscriber {
  return {
    id: String(subscriber.id),
    plateNumber: String(subscriber.plateNumber ?? ''),
    plateNumberRaw: String(subscriber.plateNumberRaw ?? ''),
    name: subscriber.ownerName ?? undefined,
    startDate: String(subscriber.startDate ?? ''),
    endDate: String(subscriber.endDate ?? '')
  };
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
        isDeleting: Boolean(garage.isDeleting),
        isLocked: Boolean(garage.isLocked),
        isSuspended: Boolean(garage.isSuspended),
        hourlyRate: normalizeGarageRate(garage.hourlyRate, profile.hourlyRate),
        overnightRate: normalizeGarageRate(garage.overnightRate, profile.overnightRate),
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

async function syncSubscribers(
  garageId: string,
  profile: NotebookGarageProfile
): Promise<{ profile: NotebookGarageProfile; error?: unknown }> {
  const storage = await getNotebook();
  const since = profile.subscribersSyncedAt ?? 0;
  let requestSyncCursor = profile.subscribersSyncCursor ?? undefined;
  let syncCursor = profile.subscribersSyncCursor ?? null;
  try {
    let serverTime = 0;
    let activeCount = -1;
    let deletionsTruncated = false;
    let cursor: string | null = null;
    let hasMore = true;
    let firstPage = true;
    while (hasMore) {
      const page = await getSubscribersDelta(garageId, since, cursor, requestSyncCursor);
      if (page.fullSyncRequired) {
        const replaced = await fullReplaceSubscribers(garageId);
        if (replaced.error) return { profile, error: replaced.error };
        return {
          profile: {
            ...profile,
            subscribersSyncedAt: replaced.serverTime,
            subscribersSyncCursor: replaced.syncCursor
          }
        };
      }
      if (requestSyncCursor !== undefined || (firstPage && since > 0)) {
        for (const id of page.deletedIds) await storage.deleteSubscriberById(id);
      }
      deletionsTruncated = deletionsTruncated || page.deletionsTruncated;
      for (const subscriber of page.changed) await storage.putSubscriber(subscriberFromDoc(subscriber));
      serverTime = page.serverTime > 0 ? page.serverTime : serverTime;
      activeCount = page.activeCount;
      if (firstPage || requestSyncCursor !== undefined) {
        syncCursor = page.syncCursor ?? syncCursor;
      }
      if (requestSyncCursor !== undefined) {
        requestSyncCursor = page.syncCursor ?? requestSyncCursor;
      }
      cursor = page.nextCursor;
      hasMore = page.hasMore;
      firstPage = false;
    }

    if (serverTime <= 0 || activeCount < 0) return { profile };

    const localCount = (await storage.listSubscribers()).length;
    if (deletionsTruncated || localCount !== activeCount) {
      const replaced = await fullReplaceSubscribers(garageId);
      if (replaced.error) return { profile, error: replaced.error };
      return {
        profile: {
          ...profile,
          subscribersSyncedAt: replaced.serverTime,
          subscribersSyncCursor: replaced.syncCursor
        }
      };
    }

    return {
      profile: {
        ...profile,
        subscribersSyncedAt: serverTime,
        subscribersSyncCursor: syncCursor
      }
    };
  } catch (err) {
    return { profile, error: err };
  }
}

/** The reconciliation fallback: uncapped full pull, then one wholesale replace. */
async function fullReplaceSubscribers(garageId: string): Promise<{ serverTime: number; syncCursor: number | null; error?: unknown }> {
  const storage = await getNotebook();
  const all: NotebookSubscriber[] = [];
  let cursor: string | null = null;
  let hasMore = true;
  let serverTime = 0;
  let syncCursor: number | null = null;
  let firstPage = true;
  try {
    while (hasMore) {
      const page = await getSubscribersDelta(garageId, 0, cursor);
      if (firstPage) syncCursor = page.syncCursor ?? null;
      for (const subscriber of page.changed) all.push(subscriberFromDoc(subscriber));
      serverTime = page.serverTime > 0 ? page.serverTime : serverTime;
      cursor = page.nextCursor;
      hasMore = page.hasMore;
      firstPage = false;
    }
    await storage.replaceSubscribers(all);
    return { serverTime, syncCursor };
  } catch (err) {
    return { serverTime, syncCursor, error: err };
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
    isDeleting: Boolean(garage.isDeleting),
    isLocked: Boolean(garage.isLocked),
    isSuspended: Boolean(garage.isSuspended),
    hourlyRate: normalizeGarageRate(garage.hourlyRate),
    overnightRate: normalizeGarageRate(garage.overnightRate),
    lastTransactionDate: typeof garage.lastTransactionDate === 'string' ? garage.lastTransactionDate : null,
    totalRevenue: Number(garage.totalRevenue ?? 0),
    totalVehiclesOut: Number(garage.totalVehiclesOut ?? 0),
    packageEndsAt: packageEndsAtOf(garage),
    subscribersSyncedAt: null
  };
  await storage.putGarageProfile(profile);
  markNotebookBootstrapped();

  return { errors };
}

/**
 * One online moment for the garage phone. Safe to call any number of times;
 * each step is idempotent and every failure is captured, never thrown.
 */
export async function runOnlineMoment(garageId: string): Promise<OnlineMomentSummary> {
  const summary: OnlineMomentSummary = { ran: false, bootstrapped: false, needsPin: false, errors: [] };
  if (!garageId) return summary;

  try {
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

    const { profile: synced, error } = await syncGarageFlags(garageId, profile);
    if (error) {
      if (isAuthError(error)) summary.needsPin = true;
      else summary.errors.push(`flags: ${errText(error)}`);
    }
    await storage.putGarageProfile(synced);

    const subs = await syncSubscribers(garageId, synced);
    if (subs.error) {
      if (isAuthError(subs.error)) summary.needsPin = true;
      else summary.errors.push(`subscribers: ${errText(subs.error)}`);
    } else {
      await storage.putGarageProfile(subs.profile);
    }
  } catch (err) {
    summary.errors.push(`sync: ${errText(err)}`);
  }

  return summary;
}
