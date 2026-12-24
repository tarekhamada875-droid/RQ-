/**
 * Garage creation write port — the D1 door for POST /api/garages/create
 * (garageRoutes/create.ts Handler 1). Mirrors the Firestore transaction
 * statement by statement in one atomic D1 batch (the idempotency claim and
 * conditional guards protect replay and concurrent retries):
 *   claim → delegate daily-quota count → PIN availability → identity
 *   conflict (nameKey / exact legacy name / phone, garages and delegates) →
 *   PIN save → garage row (counters zeroed) → quota lock → trial package
 *   ledger entry → maintained_summary/current seed → admin summary delta →
 *   activity log → cached idempotency result.
 */
import { andGuards, type D1Db, type D1Guard, type Row } from '../repos/rows';
import { insertGarageStmt, listGaragesMissingNameKey } from '../repos/garages';
import { insertActivityLogStmt } from '../repos/activityLogs';
import { checkPinAvailabilityAcrossAllD1, planEntityPinSaveD1 } from './pinRepo';
import { incrementAdminSummaryDeltaStmt } from './delegateWrites';
import { cleanupAtomicClaimStmt, createAtomicClaim, peekAtomicClaim, runAtomicBatch, type AtomicClaimArgs } from './atomicWrite';
import { normalizeArabicNameKey } from '../../garageIdentity';
import { TRIAL_PACKAGE, packageExpiryFrom } from '../../domain/packages';
import { buildActivityLogEntry } from '../../activityLogWriter';
import { MAINTAINED_SUMMARY_VERSION } from '../../workerMaintenance';

export type CreateGarageOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'quota-exceeded' }
  | { status: 'pin-taken'; takenBy: { name: string; role?: string } }
  | { status: 'name-taken'; takenBy: string }
  | { status: 'phone-taken'; takenBy: string }
  | { status: 'pin-previously-used' }
  | { status: 'created'; resultData: Row };

export interface CreateGarageDoorArgs {
  name: string;
  phone: string;
  hourlyRate: number;
  overnightRate: number;
  pin: string;
  /** B1 (2026-12-10): server secret used to fingerprint the PIN for fast login. */
  pinFastSecret?: string | null;
  callerRole: string | null;
  callerUid: string | null;
  callerName: string;
  delegateEntityId: string | null;
  createdByDelegateId?: string | null;
  createdByDelegateName?: string | null;
  referrerId?: string | null;
  referrerName?: string | null;
  referredByGarageId?: string | null;
  referredByGarageName?: string | null;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  cairoDayStartMs?: number | null;
  cairoNextDayStartMs?: number | null;
}

function newEntityId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

function changesGuard(): D1Guard {
  return { sql: 'changes() = 1', params: [] };
}

export async function createGarageDoor(db: D1Db, args: CreateGarageDoorArgs, allowRetry = true): Promise<CreateGarageOutcome> {
  const now = new Date();
  const nowMs = now.getTime();
  const claimArgs: AtomicClaimArgs | null = args.idempotencyKey ? {
    idempotencyKey: args.idempotencyKey,
    endpoint: '/api/garages/create',
    actorUid: args.callerUid ?? null,
    requestFingerprint: args.requestFingerprint ?? null
  } : null;
  if (claimArgs) {
    const existing = await peekAtomicClaim(db, claimArgs, nowMs);
    if (existing) return existing;
  }

  const hasDelegateQuota = args.callerRole === 'delegate' && Boolean(args.delegateEntityId)
    && typeof args.cairoDayStartMs === 'number' && typeof args.cairoNextDayStartMs === 'number';
  const quotaGuard: D1Guard | null = hasDelegateQuota ? {
    sql: '(SELECT COUNT(*) FROM garages WHERE createdByDelegateId = ? AND createdAt >= ? AND createdAt < ?) < 3',
    params: [args.delegateEntityId, args.cairoDayStartMs, args.cairoNextDayStartMs]
  } : null;
  if (quotaGuard) {
    const quotaRow = await db.prepare(
      'SELECT COUNT(*) AS n FROM garages WHERE createdByDelegateId = ? AND createdAt >= ? AND createdAt < ?'
    ).bind(args.delegateEntityId, args.cairoDayStartMs, args.cairoNextDayStartMs).first();
    if (Number((quotaRow as { n?: number } | null | undefined)?.n ?? 0) >= 3) return { status: 'quota-exceeded' };
  }

  const pinCheck = await checkPinAvailabilityAcrossAllD1(db, args.pin);
  if (pinCheck.taken) {
    return { status: 'pin-taken', takenBy: { name: pinCheck.name || '', role: pinCheck.role } };
  }

  const nameKey = normalizeArabicNameKey(args.name);
  const conflict = await findGarageIdentityConflictD1(db, { name: args.name, nameKey, phone: args.phone });
  if (conflict) {
    return conflict.field === 'name' ? { status: 'name-taken', takenBy: conflict.takenBy } : { status: 'phone-taken', takenBy: conflict.takenBy };
  }

  const garageId = newEntityId();
  const isDelegateCreation = args.callerRole === 'delegate';
  const isTrial = args.callerRole === 'admin' || (!args.createdByDelegateId && !isDelegateCreation);
  const status = (isDelegateCreation || args.createdByDelegateId) ? 'pending' : 'approved';
  const resultData: Row = { success: true, id: garageId };
  const claim = claimArgs ? createAtomicClaim(db, claimArgs, resultData, nowMs) : null;
  const identityGuards: D1Guard[] = [];
  if (nameKey) {
    identityGuards.push({
      sql: 'NOT EXISTS (SELECT 1 FROM garages WHERE nameKey = ? OR name = ?)',
      params: [nameKey, args.name.trim()]
    });
  }
  if (args.phone) {
    identityGuards.push(
      { sql: 'NOT EXISTS (SELECT 1 FROM garages WHERE phone = ?)', params: [args.phone] },
      { sql: 'NOT EXISTS (SELECT 1 FROM delegates WHERE phone = ?)', params: [args.phone] }
    );
  }
  const creationGuard = andGuards(claim?.guard, quotaGuard, ...identityGuards);
  const activityId = `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const activityMarkerGuard: D1Guard = {
    sql: 'EXISTS (SELECT 1 FROM activity_logs WHERE id = ?)',
    params: [activityId]
  };
  let pinPlan;
  try {
    pinPlan = await planEntityPinSaveD1(db, 'garages', garageId, args.pin, args.pinFastSecret, {
      now: nowMs,
      guard: creationGuard,
      afterGuard: activityMarkerGuard
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'PIN_PREVIOUSLY_USED') return { status: 'pin-previously-used' };
    if (error instanceof Error && error.message === 'PIN_ALREADY_TAKEN') {
      const taken = await checkPinAvailabilityAcrossAllD1(db, args.pin);
      return { status: 'pin-taken', takenBy: { name: taken.name || '', role: taken.role } };
    }
    throw error;
  }

  const garageInsert = insertGarageStmt(db, {
    id: garageId,
    name: args.name.trim(),
    nameKey,
    phone: args.phone,
    hourlyRate: args.hourlyRate,
    overnightRate: args.overnightRate,
    status,
    hasMonthlySubscribers: false,
    isTrial,
    dailyCapacity: 0,
    packageEndsAt: isTrial ? packageExpiryFrom(nowMs, TRIAL_PACKAGE.days) : null,
    packageId: isTrial ? TRIAL_PACKAGE.id : null,
    packageName: isTrial ? TRIAL_PACKAGE.name : null,
    createdByDelegateId: isDelegateCreation
      ? args.delegateEntityId
      : (args.createdByDelegateId ?? null),
    createdByDelegateName: isDelegateCreation
      ? (args.callerName || 'المندوب')
      : (args.createdByDelegateId ? (args.createdByDelegateName || 'المندوب') : null),
    referrerId: isDelegateCreation
      ? args.delegateEntityId
      : (args.createdByDelegateId ? (args.referrerId || args.createdByDelegateId) : null),
    referrerName: isDelegateCreation
      ? (args.callerName || 'المندوب')
      : (args.createdByDelegateId ? (args.referrerName || args.createdByDelegateName || 'المندوب') : null),
    referredByGarageId: isDelegateCreation ? null : (args.referredByGarageId ?? null),
    referredByGarageName: !isDelegateCreation && args.referredByGarageId ? (args.referredByGarageName || '') : null,
    referredAt: !isDelegateCreation && args.referredByGarageId ? nowMs : null,
    createdAt: nowMs,
    updatedAt: nowMs
  }, andGuards(creationGuard, pinPlan.ownershipGuard));

  const counterUpdate = db.prepare(
    `UPDATE garages SET carsInside = 0, todayCount = 0, todayRevenue = 0,
       totalRevenue = 0, totalAdminRevenue = 0, totalVehiclesOut = 0,
       isLocked = 0, isDeleting = 0
     WHERE id = ? AND changes() = 1`
  ).bind(garageId);
  const maintainedSummary = db.prepare(
    `INSERT INTO maintained_summary (garageId, docId, schemaVersion, garageIdValue, name, carsInside, isTrial, dailyCapacity, hourlyRate, updatedAt, extraJson)
     SELECT ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ? WHERE changes() = 1
     ON CONFLICT (garageId, docId) DO UPDATE SET
       schemaVersion = excluded.schemaVersion, garageIdValue = excluded.garageIdValue, name = excluded.name,
       carsInside = excluded.carsInside, isTrial = excluded.isTrial, dailyCapacity = excluded.dailyCapacity,
       hourlyRate = excluded.hourlyRate, updatedAt = excluded.updatedAt, extraJson = excluded.extraJson`
  ).bind(
    garageId, 'current', MAINTAINED_SUMMARY_VERSION, garageId, args.name.trim(),
    isTrial ? 1 : 0, args.hourlyRate, nowMs, JSON.stringify({ createdAt: now.toISOString() })
  );
  const adminSummary = incrementAdminSummaryDeltaStmt(
    db, { totalGarages: 1, activeGarages: 1 }, nowMs, changesGuard()
  );
  const activityEntry = buildActivityLogEntry({
    garageId,
    garageName: args.name.trim(),
    staffId: args.callerUid || null,
    staffName: args.callerName || 'الإدارة (إنشاء جراج)',
    actionType: 'create',
    plateNumber: 'إنشاء حساب جراج جديد',
    timestamp: now,
    amount: 0,
    details: {
      durationDays: 0,
      carsCount: 0,
      revenueAmount: 0,
      isTrial
    }
  });
  const activityLog = insertActivityLogStmt(db, {
    id: activityId,
    garageId,
    actionType: 'create',
    actorUid: args.callerUid || null,
    actorRole: args.callerRole || null,
    timestamp: nowMs,
    expireAt: activityEntry.expireAt instanceof Date ? activityEntry.expireAt.getTime() : Number(activityEntry.expireAt),
    payload: {
      garageName: activityEntry.garageName,
      staffId: activityEntry.staffId,
      staffName: activityEntry.staffName,
      plateNumber: activityEntry.plateNumber,
      amount: activityEntry.amount,
      details: activityEntry.details
    },
    createdAt: nowMs
  }, changesGuard());

  const statements = [
    ...(claim ? [claim.statement] : []),
    ...pinPlan.before,
    garageInsert,
    counterUpdate,
    maintainedSummary,
    adminSummary,
    activityLog,
    ...pinPlan.after,
    ...(claim ? [cleanupAtomicClaimStmt(db, claim, activityMarkerGuard)] : [])
  ];
  const batch = await runAtomicBatch(db, statements, claimArgs ?? undefined, nowMs);
  if ('status' in batch) return batch;
  const primaryIndex = (claim ? 1 : 0) + pinPlan.before.length;
  if (Number(batch.results[primaryIndex]?.meta.changes ?? 0) > 0) return { status: 'created', resultData };

  if (claimArgs) {
    const existing = await peekAtomicClaim(db, claimArgs, nowMs);
    if (existing) return existing;
  }
  if (hasDelegateQuota) {
    const latestQuota = await db.prepare(
      'SELECT COUNT(*) AS n FROM garages WHERE createdByDelegateId = ? AND createdAt >= ? AND createdAt < ?'
    ).bind(args.delegateEntityId, args.cairoDayStartMs, args.cairoNextDayStartMs).first();
    if (Number((latestQuota as { n?: number } | null | undefined)?.n ?? 0) >= 3) {
      return { status: 'quota-exceeded' };
    }
  }
  const latestPin = await checkPinAvailabilityAcrossAllD1(db, args.pin);
  if (latestPin.taken) return { status: 'pin-taken', takenBy: { name: latestPin.name || '', role: latestPin.role } };
  const latestConflict = await findGarageIdentityConflictD1(db, { name: args.name, nameKey, phone: args.phone });
  if (latestConflict) {
    return latestConflict.field === 'name'
      ? { status: 'name-taken', takenBy: latestConflict.takenBy }
      : { status: 'phone-taken', takenBy: latestConflict.takenBy };
  }
  if (allowRetry) return createGarageDoor(db, args, false);
  throw new Error('GARAGE_CREATE_CONFLICT');
}

export interface GarageIdentityConflictD1 {
  field: 'name' | 'phone';
  kind: 'garage' | 'delegate';
  takenBy: string;
}

/**
 * D1 counterpart of findGarageIdentityConflict — same deterministic order
 * (name conflicts first, then phone; garages before delegates), same
 * normalizeArabicNameKey + raw-name and derived legacy-name fallbacks.
 */
export async function findGarageIdentityConflictD1(
  db: D1Db,
  params: { name: string; nameKey: string | null; phone: string; excludeGarageId?: string }
): Promise<GarageIdentityConflictD1 | null> {
  type Pending = { field: 'name' | 'phone'; kind: 'garage' | 'delegate'; rows: Array<Record<string, unknown>> };
  const pending: Pending[] = [];

  if (params.name && typeof params.name === 'string') {
    const key = normalizeArabicNameKey(params.name);
    if (key) {
      pending.push({ field: 'name', kind: 'garage', rows: await queryLimit(db, 'SELECT * FROM garages WHERE nameKey = ? LIMIT 5', key) });
      const rawName = params.name.trim();
      if (rawName && rawName !== key) {
        pending.push({ field: 'name', kind: 'garage', rows: await queryLimit(db, 'SELECT * FROM garages WHERE name = ? LIMIT 5', rawName) });
      }
      const legacyRows = await listGaragesMissingNameKey(db);
      pending.push({
        field: 'name',
        kind: 'garage',
        rows: legacyRows.filter((row) => normalizeArabicNameKey(row.name) === key)
      });
    }
  }

  if (params.phone && typeof params.phone === 'string') {
    pending.push({ field: 'phone', kind: 'garage', rows: await queryLimit(db, 'SELECT * FROM garages WHERE phone = ? LIMIT 5', params.phone) });
    pending.push({ field: 'phone', kind: 'delegate', rows: await queryLimit(db, 'SELECT * FROM delegates WHERE phone = ? LIMIT 5', params.phone) });
  }

  for (const entry of pending) {
    for (const row of entry.rows) {
      if (params.excludeGarageId && String(row.id) === params.excludeGarageId) continue;
      return { field: entry.field, kind: entry.kind, takenBy: String(row.name || '') };
    }
  }
  return null;
}

async function queryLimit(db: D1Db, sql: string, ...params: unknown[]): Promise<Array<Record<string, unknown>>> {
  const result = await db.prepare(sql).bind(...params).all();
  return (result.results || []) as Array<Record<string, unknown>>;
}
