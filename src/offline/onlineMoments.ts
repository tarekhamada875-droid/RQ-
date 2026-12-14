/**
 * Online moments — the ONLY time a local-first garage phone talks to the
 * bank (owner plan: "the phone sleeps; when it needs money, it wakes up").
 *
 * One calm pass, in order:
 *   1. settle the active box if chips were burned offline (money goes home)
 *   2. sync the garage's FLAGS + rates from the bank (lock/suspend/delete,
 *      hourly/overnight prices) — never counts or revenue, the notebook
 *      is the truth for those
 *   3. sync the subscriber list (paginated, capped)
 *   4. cut a fresh box if the wallet has credits and no box is active
 *
 * Rules: never throws, never blocks the UI, and only runs for garages that
 * already have a notebook profile (opted in). A failed step just leaves a
 * note in the summary — the next online moment retries it.
 */

import { ApiError } from '../api/apiClient';
import { garageService } from '../services/garageService';
import { adminSubscriberService } from '../services/adminSubscriberService';
import { isLocalFirstEnabled } from './flag';
import { getNotebook } from './notebookInstance';
import { cutChipBox, settleChipBox } from './boxService';
import type { NotebookGarageProfile, NotebookSubscriber } from './types';

const MAX_SUBSCRIBER_PAGES = 20;

export interface OnlineMomentSummary {
  ran: boolean;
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
}async function syncGarageFlags(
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
 * One online moment for the garage phone. Safe to call any number of times;
 * each step is idempotent and every failure is captured, never thrown.
 */
export async function runOnlineMoment(garageId: string): Promise<OnlineMomentSummary> {
  const summary: OnlineMomentSummary = { ran: false, settled: false, cut: false, needsPin: false, errors: [] };
  if (!isLocalFirstEnabled() || !garageId) return summary;

  const storage = await getNotebook();
  const profile = await storage.getGarageProfile();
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
