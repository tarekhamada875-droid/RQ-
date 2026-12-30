/**
 * Garage update write port — the D1 door for POST /api/garages/update
 * (garageRoutes/update.ts Handler 2). Mirrors the Firestore transaction
 * statement by statement: existence check → deletion fence → server-side
 * 30-day rate-change cooldown (read from the stored row, never the
 * request) → name/phone identity conflict (excluding this garage) →
 * field patch → trial package stamped on first approval →
 * admin-summary stale mark.
 */
import { type D1Db, type D1PreparedStatement, type D1Guard } from '../repos/rows';
import { getGarageDoc, updateGarageFieldsStmt } from '../repos/garages';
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
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object' && value && typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (value.trim() && Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export async function updateGarageDoor(db: D1Db, args: UpdateGarageDoorArgs, allowRetry = true): Promise<UpdateGarageOutcome> {
  const now = new Date();
  const garage = await getGarageDoc(db, args.garageId);
  if (!garage) return { status: 'not-found' };
  if (!canMutateGarageOwnedData({ isDeleting: garage.isDeleting })) return { status: 'deletion-in-progress' };
  const garageVersionMs = parseStoredTimestampMs(garage.updatedAt);

  const updates: Record<string, any> = { ...args.updates, updatedAt: now };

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

  // Nomination reset (owner decision 2026-12-17): the referral reward only
  // counts purchases made after the current nomination was set, so changing
  // (or clearing) the nominated garage restarts that clock and zeroes the
  // reward days already paid to the previous referrer.
  if (updates.referredByGarageId !== undefined && updates.referredByGarageId !== garage.referredByGarageId) {
    updates.referredAt = updates.referredByGarageId ? now : null;
    updates.referralRewardDaysGranted = 0;
  }

  if (
    updates.status === 'approved'
    && !garage.isTrial
    && garage.status !== 'approved'
    && (garage.packageEndsAt === null || garage.packageEndsAt === undefined)
    && !garage.packageId
  ) {
    updates.packageEndsAt = packageExpiryFrom(now.getTime(), TRIAL_PACKAGE.days);
    updates.packageId = TRIAL_PACKAGE.id;
    updates.packageName = TRIAL_PACKAGE.name;
    updates.isTrial = true;
  }

  const versionGuard: D1Guard = {
    sql: 'updatedAt IS ? AND COALESCE(isDeleting, 0) = 0',
    params: [garageVersionMs]
  };
  const update = updateGarageFieldsStmt(db, args.garageId, updates, versionGuard);
  if (!update) return { status: 'updated' };
  const statements: D1PreparedStatement[] = [update];
  if (args.markSummaryStale) statements.push(markAdminSummaryStaleStmt(db, now.getTime()));
  const results = await db.batch(statements);
  if (Number(results[0]?.meta.changes ?? 0) > 0) return { status: 'updated' };

  const latest = await getGarageDoc(db, args.garageId);
  if (!latest) return { status: 'not-found' };
  if (!canMutateGarageOwnedData({ isDeleting: latest.isDeleting })) return { status: 'deletion-in-progress' };
  if (allowRetry) return updateGarageDoor(db, args, false);
  const error = new Error('GARAGE_UPDATE_CONFLICT') as Error & { statusCode: number };
  error.statusCode = 409;
  throw error;
}

function markAdminSummaryStaleStmt(db: D1Db, nowMs: number): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO admin_summary (id, schemaVersion, summaryScope, stale, updatedAt)
     SELECT 'global', ?, 'admin', 1, ? WHERE changes() = 1
     ON CONFLICT (id) DO UPDATE SET
       stale = 1,
       schemaVersion = excluded.schemaVersion,
       summaryScope = excluded.summaryScope,
       updatedAt = excluded.updatedAt`
  ).bind(MAINTAINED_SUMMARY_VERSION, nowMs);
}
