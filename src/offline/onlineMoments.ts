import { ApiError } from '../api/apiClient';
import { garageService } from '../services/garageService';
import { normalizeGarageRate } from '../../shared/domain/garageRates';
import { getNotebook } from './notebookInstance';
import { markNotebookBootstrapped } from './storageHealth';
import type { NotebookGarageProfile } from './types';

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
  profile: NotebookGarageProfile,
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
        packageEndsAt: packageEndsAtOf(garage),
      };
    } else {
      profile = { ...profile, isDeleting: true };
    }
    return { profile };
  } catch (err) {
    return { profile, error: err };
  }
}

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
    subscribersSyncedAt: null,
  };
  await storage.putGarageProfile(profile);
  markNotebookBootstrapped();
  return { errors };
}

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
  } catch (err) {
    summary.errors.push(`sync: ${errText(err)}`);
  }

  return summary;
}
