/**
 * Garage creation write port — the D1 door for POST /api/garages/create
 * (garageRoutes/create.ts Handler 1). Mirrors the Firestore transaction
 * statement by statement (D1 has no interactive transactions; the
 * idempotency claim is the concurrency guard, INSERT OR REPLACE keeps every
 * step idempotent on replay):
 *   claim → delegate daily-quota count → PIN availability → identity
 *   conflict (nameKey / exact legacy name / phone, garages and delegates) →
 *   PIN save → garage row (counters zeroed) → quota lock → trial-credit
 *   ledger entry → maintained_summary/current seed → admin summary delta →
 *   activity log → cached idempotency result.
 */
import { runStmt, type D1Db, type Row } from '../repos/rows';
import { claimIdempotencyRecord, saveIdempotencyResult } from '../repos/idempotency';
import { insertGarage } from '../repos/garages';
import { insertLedgerEntry } from '../repos/creditLedger';
import { insertActivityLog } from '../repos/activityLogs';
import { saveEntityPinD1, checkPinAvailabilityAcrossAllD1 } from './pinRepo';
import { incrementAdminSummaryDelta } from './delegateWrites';
import { normalizeArabicNameKey } from '../../garageIdentity';
import { grantTrialCredits, materializeCreditLedgerEntry } from '../../domain/prepaidCreditLedger';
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
  delegateQuotaDateKey?: string | null;
  cairoDayStartMs?: number | null;
  cairoNextDayStartMs?: number | null;
}

function newEntityId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

export async function createGarageDoor(db: D1Db, args: CreateGarageDoorArgs): Promise<CreateGarageOutcome> {
  const now = new Date();
  const nowMs = now.getTime();
  let claimId: string | null = null;
  if (args.idempotencyKey) {
    const claim = await claimIdempotencyRecord(db, {
      idempotencyKey: args.idempotencyKey,
      endpoint: '/api/garages/create',
      actorUid: args.callerUid ?? null,
      requestFingerprint: args.requestFingerprint ?? null
    }, nowMs);
    if (claim.status === 'duplicate') return { status: 'duplicate', cachedResult: claim.cachedResult };
    if (claim.status === 'reuse-error') return { status: 'reuse-error' };
    claimId = claim.id;
  }

  if (args.callerRole === 'delegate' && args.delegateEntityId && args.delegateQuotaDateKey) {
    const quotaRow = await db.prepare(
      'SELECT COUNT(*) AS n FROM garages WHERE createdByDelegateId = ? AND createdAt >= ? AND createdAt < ?'
    ).bind(args.delegateEntityId, args.cairoDayStartMs, args.cairoNextDayStartMs).first();
    if (Number((quotaRow as any)?.n ?? 0) >= 3) return { status: 'quota-exceeded' };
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
  const isTrial = args.callerRole === 'admin' || (!args.createdByDelegateId && args.callerRole !== 'delegate');
  const trialCreditAmount = isTrial ? 50 : 0;
  const status = (args.callerRole === 'delegate' || args.createdByDelegateId) ? 'pending' : 'approved';

  try {
    await saveEntityPinD1(db, 'garages', garageId, args.pin, args.pinFastSecret);
  } catch (error) {
    if (error instanceof Error && error.message === 'PIN_PREVIOUSLY_USED') return { status: 'pin-previously-used' };
    throw error;
  }

  await insertGarage(db, {
    id: garageId,
    name: args.name.trim(),
    nameKey,
    phone: args.phone,
    hourlyRate: args.hourlyRate,
    overnightRate: args.overnightRate,
    billingModel: 'prepaid_credits',
    status,
    hasMonthlySubscribers: false,
    isTrial,
    dailyCapacity: 0,
    credits: trialCreditAmount,
    createdByDelegateId: args.callerRole === 'delegate'
      ? args.delegateEntityId
      : (args.createdByDelegateId ?? null),
    createdByDelegateName: args.callerRole === 'delegate'
      ? (args.createdByDelegateName || args.callerName || 'المندوب')
      : (args.createdByDelegateId ? (args.createdByDelegateName || 'المندوب') : null),
    referrerId: args.callerRole === 'delegate'
      ? args.delegateEntityId
      : (args.createdByDelegateId ? (args.referrerId || args.createdByDelegateId) : null),
    referrerName: args.callerRole === 'delegate'
      ? (args.referrerName || args.createdByDelegateName || args.callerName || 'المندوب')
      : (args.createdByDelegateId ? (args.referrerName || args.createdByDelegateName || 'المندوب') : null),
    referredByGarageId: args.referredByGarageId ?? null,
    referredByGarageName: args.referredByGarageId ? (args.referredByGarageName || '') : null,
    createdAt: nowMs,
    updatedAt: nowMs
  });
  // The fs doc seeds every counter explicitly; the D1 row defaults them to
  // NULL — zero them so reads see the same numbers.
  await runStmt(
    db,
    `UPDATE garages SET carsInside = 0, carsInsideCount = 0, todayCount = 0, todayRevenue = 0,
       totalRevenue = 0, totalAdminRevenue = 0, totalVehiclesOut = 0, totalGaragesReferredCount = 0,
       isLocked = 0, isDeleting = 0
     WHERE id = ?`,
    garageId
  );

  if (args.callerRole === 'delegate' && args.delegateEntityId && args.delegateQuotaDateKey) {
    await runStmt(
      db,
      `INSERT INTO delegate_garage_creation_quota_locks (id, delegateId, dateKey, createdAt)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET delegateId = excluded.delegateId, dateKey = excluded.dateKey, createdAt = excluded.createdAt`,
      `${encodeURIComponent(args.delegateEntityId)}_${args.delegateQuotaDateKey}`,
      args.delegateEntityId,
      args.delegateQuotaDateKey,
      nowMs
    );
  }

  if (isTrial) {
    const trialTransition = grantTrialCredits({
      balance: 0,
      amount: trialCreditAmount,
      garageId,
      actorUid: args.callerUid || 'system',
      actorRole: args.callerRole || 'system',
      reason: 'New garage trial credit grant',
      occurredAt: now.toISOString(),
      idempotencyKey: `garage-create:${garageId}:trial`,
    });
    if (trialTransition.ok === false) throw new Error(trialTransition.error);
    const trialLedger = materializeCreditLedgerEntry(trialTransition.value.entry);
    if (trialLedger.ok === false) throw new Error(trialLedger.error);
    await insertLedgerEntry(db, {
      id: trialLedger.value.entryId,
      garageId: trialLedger.value.garageId,
      garageName: args.name.trim(),
      kind: trialLedger.value.kind,
      amount: trialLedger.value.amount,
      balanceBefore: trialLedger.value.balanceBefore,
      balanceAfter: trialLedger.value.balanceAfter,
      actorUid: trialLedger.value.actorUid,
      actorRole: trialLedger.value.actorRole,
      reason: trialLedger.value.reason,
      occurredAt: trialLedger.value.occurredAt,
      idempotencyKey: trialLedger.value.idempotencyKey,
      source: 'garage_creation_trial',
      createdAt: nowMs
    });
  }

  await runStmt(
    db,
    `INSERT INTO maintained_summary (garageId, docId, schemaVersion, garageIdValue, name, carsInside, isTrial, dailyCapacity, hourlyRate, updatedAt, extraJson)
     VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?)
     ON CONFLICT (garageId, docId) DO UPDATE SET
       schemaVersion = excluded.schemaVersion, garageIdValue = excluded.garageIdValue, name = excluded.name,
       carsInside = excluded.carsInside, isTrial = excluded.isTrial, dailyCapacity = excluded.dailyCapacity,
       hourlyRate = excluded.hourlyRate, updatedAt = excluded.updatedAt, extraJson = excluded.extraJson`,
    garageId, 'current', MAINTAINED_SUMMARY_VERSION, garageId, args.name.trim(),
    isTrial ? 1 : 0, args.hourlyRate, nowMs,
    JSON.stringify({ createdAt: now.toISOString() })
  );
  await incrementAdminSummaryDelta(db, { totalGarages: 1, activeGarages: 1 });

  const activityEntry = buildActivityLogEntry({
    garageId,
    garageName: args.name.trim(),
    staffId: args.callerUid || null,
    staffName: args.callerName || 'الإدارة (إنشاء جراج)',
    actionType: 'create',
    plateNumber: 'إنشاء حساب جراج جديد (نظام الرصيد)',
    timestamp: now,
    amount: 0,
    details: {
      durationDays: 0,
      carsCount: 0,
      revenueAmount: 0,
      isTrial,
      trialCreditsGranted: trialCreditAmount
    }
  });
  await insertActivityLog(db, {
    id: `log_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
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
  });

  const resultData: Row = { success: true, id: garageId };
  if (claimId) await saveIdempotencyResult(db, claimId, resultData);
  return { status: 'created', resultData };
}

export interface GarageIdentityConflictD1 {
  field: 'name' | 'phone';
  kind: 'garage' | 'delegate';
  takenBy: string;
}

/**
 * D1 counterpart of findGarageIdentityConflict — same deterministic order
 * (name conflicts first, then phone; garages before delegates), same
 * normalizeArabicNameKey + exact raw-name legacy fallback.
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
