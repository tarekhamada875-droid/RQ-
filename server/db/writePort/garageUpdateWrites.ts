/**
 * Garage update write port — the D1 door for POST /api/garages/update
 * (garageRoutes/update.ts Handler 2). Mirrors the Firestore transaction
 * statement by statement: existence check → deletion fence → server-side
 * 30-day rate-change cooldown (read from the stored row, never the
 * request) → name/phone identity conflict (excluding this garage) →
 * field patch → trial package stamped on first approval →
 * admin-summary stale mark.
 */
import { runStmt, firstRow, type D1Db } from '../repos/rows';
import { getGarageDoc, updateGarageFields } from '../repos/garages';
import { findGarageIdentityConflictD1 } from './garageCreateWrites';
import { canMutateGarageOwnedData } from '../../domain/authorization';
import { normalizeArabicNameKey } from '../../garageIdentity';
import { TRIAL_PACKAGE, packageExpiryFrom } from '../../domain/packages';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';
import { RATE_CHANGE_COOLDOWN_MS } from '../../domain/limits';
import { selectGarageRates } from '../../../shared/domain/garageRates';


export type UpdateGarageOutcome =
  | { status: 'not-found' }
  | { status: 'deletion-in-progress' }
  | { status: 'cooldown-active'; daysRemaining: number; nextAllowedDate: string }
  | { status: 'name-taken'; takenBy: string }
  | { status: 'phone-taken'; takenBy: string }
  | { status: 'rate-required' }
  | { status: 'updated' };

export interface UpdateGarageDoorArgs {
  garageId: string;
  /** Already filtered to allowedKeys with the phone normalized by the route. */
  updates: Record<string, any>;
  isRateChangeRequest: boolean;
  actorUid: string | null;
  markSummaryStale: boolean;
}

function parseStoredTimestampMs(value: unknown): number | null {
  if (!value) return null;
  if (typeof value === 'object' && value && typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export async function updateGarageDoor(db: D1Db, args: UpdateGarageDoorArgs): Promise<UpdateGarageOutcome> {
  const now = new Date();
  const garage = await getGarageDoc(db, args.garageId);
  if (!garage) return { status: 'not-found' };
  if (!canMutateGarageOwnedData({ isDeleting: garage.isDeleting })) return { status: 'deletion-in-progress' };

  const updates: Record<string, any> = { ...args.updates };

  if (args.isRateChangeRequest) {
    const hourlyRate = updates.hourlyRate !== undefined ? updates.hourlyRate : garage.hourlyRate;
    const overnightRate = updates.overnightRate !== undefined ? updates.overnightRate : garage.overnightRate;
    if (!selectGarageRates(hourlyRate, overnightRate).hasPaidRate) return { status: 'rate-required' };
    const lastChangeMs = parseStoredTimestampMs((garage as { lastRateChangeDate?: unknown }).lastRateChangeDate);
    if (lastChangeMs !== null && (now.getTime() - lastChangeMs) < RATE_CHANGE_COOLDOWN_MS) {
      const daysRemaining = Math.ceil((RATE_CHANGE_COOLDOWN_MS - (now.getTime() - lastChangeMs)) / (24 * 60 * 60 * 1000));
      return {
        status: 'cooldown-active',
        daysRemaining: Math.max(1, daysRemaining),
        nextAllowedDate: new Date(lastChangeMs + RATE_CHANGE_COOLDOWN_MS).toISOString()
      };
    }
    updates.lastRateChangeDate = now;
  }

  if (typeof updates.name === 'string' || typeof updates.phone === 'string') {
    const conflict = await findGarageIdentityConflictD1(db, {
      name: typeof updates.name === 'string' ? updates.name : '',
      nameKey: null,
      phone: typeof updates.phone === 'string' ? updates.phone : '',
      excludeGarageId: args.garageId
    });
    if (conflict) {
      return conflict.field === 'name' ? { status: 'name-taken', takenBy: conflict.takenBy } : { status: 'phone-taken', takenBy: conflict.takenBy };
    }
  }
  if (typeof updates.name === 'string') {
    updates.nameKey = normalizeArabicNameKey(updates.name);
  }

  await updateGarageFields(db, args.garageId, updates);

  // Nomination reset (owner decision 2026-12-17): the referral reward only
  // counts purchases made after the current nomination was set, so changing
  // (or clearing) the nominated garage restarts that clock and zeroes the
  // reward days already paid to the previous referrer.
  if (updates.referredByGarageId !== undefined && updates.referredByGarageId !== garage.referredByGarageId) {
    await updateGarageFields(db, args.garageId, {
      referredAt: updates.referredByGarageId ? now : null,
      referralRewardDaysGranted: 0
    });
  }

  if (
    updates.status === 'approved'
    && !garage.isTrial
    && garage.status !== 'approved'
    && (garage.packageEndsAt === null || garage.packageEndsAt === undefined)
    && !garage.packageId
  ) {
    await updateGarageFields(db, args.garageId, {
      packageEndsAt: packageExpiryFrom(now.getTime(), TRIAL_PACKAGE.days),
      packageId: TRIAL_PACKAGE.id,
      packageName: TRIAL_PACKAGE.name,
      isTrial: true,
      updatedAt: now
    });
  }

  if (args.markSummaryStale) {
    await markAdminSummaryStale(db, now.getTime());
  }
  return { status: 'updated' };
}

/** Mirrors the fs stale-mark on admin_summary/global (set merge). */
async function markAdminSummaryStale(db: D1Db, nowMs: number): Promise<void> {
  const existing = await firstRow(db, "SELECT id FROM admin_summary WHERE id = 'global'");
  if (!existing) {
    await db.prepare(
      "INSERT INTO admin_summary (id, schemaVersion, summaryScope, stale, updatedAt) VALUES ('global', ?, 'admin', 1, ?)"
    ).bind(MAINTAINED_SUMMARY_VERSION, nowMs).run();
    return;
  }
  await runStmt(
    db,
    "UPDATE admin_summary SET stale = 1, schemaVersion = ?, summaryScope = 'admin', updatedAt = ? WHERE id = 'global'",
    MAINTAINED_SUMMARY_VERSION,
    nowMs
  );
}
