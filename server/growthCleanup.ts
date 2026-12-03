import { adminDb } from './firebaseAdmin';
import { getCairoDateKey } from './projections';

/**
 * Growth cleanup (audit 2026-11-21; capacity pass D4 2026-11-30): record
 * families that would otherwise grow forever —
 *   - idempotency_records/{hash}   (only consulted for 24 h, then dead weight)
 *   - activity_logs                (30-day rolling window; expireAt is stamped
 *     by buildActivityLogEntry. The Firestore TTL policy is the primary
 *     deleter — this sweep is the backstop AND the deleter until the owner
 *     enables that policy; see docs/OPERATIONS.md.)
 *   - session_index/{...}          (deactivated sessions accumulate forever)
 *   - garages/{id}/vehicles        (legacy pre-D5 status:'outside' shells.
 *     Since 2026-11-30 check-out deletes the finished visit doc itself, so
 *     no new shells appear; this drains the one-time legacy stock.)
 *   - garages/{id}/events          (the movement diary was retired 2026-11-30
 *     — D2 stop-both. vehicle_entered/vehicle_exited docs are dead weight;
 *     money events (commission_earned, vehicle_deleted, credit/settlement
 *     events) are the owner's books and are NEVER touched here.)
 *
 * Scheduling: piggybacks on the scheduled cron (four daily UTC ticks whose
 * intersection with the DST-shifted Cairo windows is guaranteed — see
 * wrangler.deploy.toml) and
 * self-gates to a once-a-day window (Cairo 04:00–04:04, ≈2 useful cron ticks/day,
 * all idempotent page deletes).
 *
 * D4 capacity contract (numbers in docs/OPERATIONS.md):
 *   - Bounded: at most MAX_PAGES_PER_FAMILY pages × BATCH_SIZE docs per
 *     family per invocation.
 *   - Quota-safe: the whole run shares ONE delete budget (default
 *     DEFAULT_DELETE_BUDGET_PER_RUN; raise via the CLEANUP_DELETE_BUDGET_PER_RUN
 *     env var after flipping to Blaze) so a backlog can never eat the
 *     production write quota — families drain in priority order.
 *   - Visible: when a family cannot finish (page cap or budget), the run
 *     logs a `CAP REACHED` warning naming the family instead of failing
 *     silently.
 *
 * Safety:
 *   - idempotency_records: only docs whose expiresAt is >24 h past are
 *     deleted (the 24 h TTL check in idempotency.ts already ignores them).
 *   - activity_logs: only docs already past their own expireAt (+72 h grace
 *     so the TTL policy, once enabled, does the line first at zero quota).
 *   - session_index: single-field range query on updatedAt (auto-index — no
 *     composite index needed); ONLY docs with isActive !== true are deleted,
 *     and 90-day-old docs are inactive in practice because active sessions
 *     refresh updatedAt on every heartbeat.
 *   - The vehicles/events sweeps match exact single field values
 *     (status:'outside' / the two retired diary event types) via automatic
 *     single-field indexes — subscriber profiles, money events, and any
 *     other document shape can never match.
 */

const IDEMPOTENCY_RETENTION_AFTER_EXPIRY_MS = 24 * 60 * 60 * 1000; // delete ≥24 h after logical expiry
const SESSION_INDEX_RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
// Root session docs were retired (#937); the nightly sweep drains the legacy
// stock (docs untouched by code since then) so they cannot accumulate forever.
const ROOT_SESSION_COLLECTIONS = ['admin_sessions', 'delegate_sessions', 'garage_sessions'] as const;
const ACTIVITY_LOG_SWEEP_GRACE_MS = 72 * 60 * 60 * 1000; // let the TTL policy win when enabled
const BATCH_SIZE = 450;
const MAX_PAGES_PER_FAMILY = 12;
const DIARY_EVENT_MAX_PAGES_PER_TYPE = 2;
const DEFAULT_DELETE_BUDGET_PER_RUN = 1200;
const DIARY_EVENT_TYPES = ['vehicle_entered', 'vehicle_exited'] as const;

export type GrowthCleanupResult = {
  ran: boolean;
  reason?: string;
  idempotencyDeleted: number;
  sessionIndexDeleted: number;
  activityLogsDeleted: number;
  rootSessionsDeleted: number;
  outsideVehiclesDeleted: number;
  diaryEventsDeleted: number;
  /** Families that could not finish within their page/budget bounds. */
  capReachedFamilies: string[];
  budgetExhausted: boolean;
  /** Per-family failures (e.g. a query the REST translator rejected). */
  familyErrors: string[];
};

export function isGrowthCleanupWindow(now: Date): boolean {
  const { hour, minute } = cairoClockParts(now);
  return hour === 4 && minute <= 4;
}

function cairoClockParts(now: Date): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(now);
  const [hour, minute] = parts.split(':').map((value) => Number.parseInt(value, 10));
  return { hour: Number.isFinite(hour) ? hour : -1, minute: Number.isFinite(minute) ? minute : -1 };
}

type DrainSnapshotDoc = { id: string; data?: () => any; ref?: any };
type DrainQuery = { get: () => Promise<{ empty: boolean; size?: number; docs: DrainSnapshotDoc[] }> };

type DrainParams = {
  family: string;
  /** Top-level collections can rebuild a ref from the doc id; collectionGroup docs must carry ref. */
  fallbackCollection: string | null;
  maxPages: number;
  makeQuery: () => DrainQuery;
  skip?: (data: any) => boolean;
};

/** Shared per-run budget, mutated by drainFamily on every committed batch. */
type DrainState = { budget: number };

/**
 * Delete up to maxPages pages of docs from one family, honoring the shared
 * budget. Returns the number deleted; mutates state.budget and records
 * shortfalls (cap reached / budget exhausted) on the result.
 */
async function drainFamily(params: DrainParams, state: DrainState, result: GrowthCleanupResult): Promise<number> {
  let deleted = 0;
  for (let page = 0; page < params.maxPages; page += 1) {
    if (state.budget <= 0) {
      result.budgetExhausted = true;
      result.capReachedFamilies.push(params.family);
      return deleted;
    }
    const snap = await params.makeQuery().get();
    if (snap.empty || snap.docs.length === 0) return deleted;
    const batch = adminDb.batch();
    let batchDeletes = 0;
    for (const doc of snap.docs) {
      if (batchDeletes >= state.budget) break; // trim the batch to the remaining budget
      if (params.skip?.(doc.data?.() ?? {})) continue;
      const ref = doc.ref || (params.fallbackCollection ? adminDb.doc(`${params.fallbackCollection}/${doc.id}`) : null);
      if (!ref) continue;
      batch.delete(ref);
      batchDeletes += 1;
    }
    if (batchDeletes > 0) {
      await batch.commit();
      state.budget -= batchDeletes;
      deleted += batchDeletes;
    }
    // A short page means the query is drained for today.
    if (snap.docs.length < BATCH_SIZE) return deleted;
  }
  // Every page came back full — there is more work than the pages allow.
  result.capReachedFamilies.push(params.family);
  return deleted;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runGrowthCleanupOncePerDay(now: Date = new Date(), opts?: { deleteBudget?: number }): Promise<GrowthCleanupResult> {
  const result: GrowthCleanupResult = {
    ran: false,
    idempotencyDeleted: 0,
    sessionIndexDeleted: 0,
    activityLogsDeleted: 0,
    rootSessionsDeleted: 0,
    outsideVehiclesDeleted: 0,
    diaryEventsDeleted: 0,
    capReachedFamilies: [],
    budgetExhausted: false,
    familyErrors: []
  };

  // Self-gate: only act in the 04:00–04:04 Cairo window (≈2 useful cron
  // invocations/day, all idempotent page deletes).
  if (!isGrowthCleanupWindow(now)) {
    const { hour, minute } = cairoClockParts(now);
    result.reason = `outside_daily_window(cairo ${hour}:${String(minute).padStart(2, '0')})`;
    return result;
  }
  result.ran = true;

  const state: DrainState = { budget: Math.max(1, Math.floor(opts?.deleteBudget ?? DEFAULT_DELETE_BUDGET_PER_RUN)) };
  const idempotencyCutoff = new Date(now.getTime() - IDEMPOTENCY_RETENTION_AFTER_EXPIRY_MS);
  const activityCutoff = new Date(now.getTime() - ACTIVITY_LOG_SWEEP_GRACE_MS);
  const sessionCutoff = new Date(now.getTime() - SESSION_INDEX_RETENTION_MS);

  // Priority order: recurring growth first, one-time legacy stock last.
  try {
    result.idempotencyDeleted = await drainFamily({
      family: 'idempotency_records',
      fallbackCollection: 'idempotency_records',
      maxPages: MAX_PAGES_PER_FAMILY,
      makeQuery: () => adminDb.collection('idempotency_records').where('expiresAt', '<', idempotencyCutoff).limit(BATCH_SIZE)
    }, state, result);
  } catch (err) {
    result.familyErrors.push(`idempotency_records: ${errorMessage(err)}`);
  }

  try {
    result.activityLogsDeleted = await drainFamily({
      family: 'activity_logs',
      fallbackCollection: 'activity_logs',
      maxPages: MAX_PAGES_PER_FAMILY,
      makeQuery: () => adminDb.collection('activity_logs').where('expireAt', '<', activityCutoff).limit(BATCH_SIZE)
    }, state, result);
  } catch (err) {
    result.familyErrors.push(`activity_logs: ${errorMessage(err)}`);
  }

  try {
    result.sessionIndexDeleted = await drainFamily({
      family: 'session_index',
      fallbackCollection: 'session_index',
      maxPages: MAX_PAGES_PER_FAMILY,
      // The isActive filter is applied client-side so no composite index is
      // required; never touch live sessions.
      skip: (data) => data.isActive === true,
      makeQuery: () => adminDb.collection('session_index').where('updatedAt', '<', sessionCutoff).limit(BATCH_SIZE)
    }, state, result);
  } catch (err) {
    result.familyErrors.push(`session_index: ${errorMessage(err)}`);
  }

  for (const sessionsRoot of ROOT_SESSION_COLLECTIONS) {
    try {
      result.rootSessionsDeleted += await drainFamily({
        family: `root_session_docs(${sessionsRoot})`,
        fallbackCollection: sessionsRoot,
        maxPages: MAX_PAGES_PER_FAMILY,
        // Root docs are written at login with lastActive; nothing writes them
        // since #937, so any doc whose lastActive is past the 90-day retention
        // is unreferenced legacy stock. (Single-field range query — auto-index.)
        makeQuery: () => adminDb.collection(sessionsRoot).where('lastActive', '<', sessionCutoff).limit(BATCH_SIZE)
      }, state, result);
    } catch (err) {
      result.familyErrors.push(`root_session_docs(${sessionsRoot}): ${errorMessage(err)}`);
    }
  }

  try {
    result.outsideVehiclesDeleted = await drainFamily({
      family: 'legacy_outside_vehicles',
      fallbackCollection: null,
      maxPages: MAX_PAGES_PER_FAMILY,
      makeQuery: () => adminDb.collectionGroup('vehicles').where('status', '==', 'outside').limit(BATCH_SIZE)
    }, state, result);
  } catch (err) {
    result.familyErrors.push(`legacy_outside_vehicles: ${errorMessage(err)}`);
  }

  for (const eventType of DIARY_EVENT_TYPES) {
    try {
      result.diaryEventsDeleted += await drainFamily({
        family: 'diary_events',
        fallbackCollection: null,
        maxPages: DIARY_EVENT_MAX_PAGES_PER_TYPE,
        makeQuery: () => adminDb.collectionGroup('events').where('eventType', '==', eventType).limit(BATCH_SIZE)
      }, state, result);
    } catch (err) {
      result.familyErrors.push(`diary_events(${eventType}): ${errorMessage(err)}`);
    }
  }

  // D4 acceptance: shortfalls are visible instead of silent.
  if (result.capReachedFamilies.length > 0 || result.familyErrors.length > 0) {
    console.warn(
      `[Worker Cleanup] CAP REACHED for ${getCairoDateKey(now)}: families=[${[...new Set(result.capReachedFamilies)].join(', ')}] ` +
      `deleted={idempotency:${result.idempotencyDeleted}, activityLogs:${result.activityLogsDeleted}, sessionIndex:${result.sessionIndexDeleted}, rootSessions:${result.rootSessionsDeleted}, outsideVehicles:${result.outsideVehiclesDeleted}, diaryEvents:${result.diaryEventsDeleted}} ` +
      `budgetExhausted=${result.budgetExhausted} errors=[${result.familyErrors.join(' | ')}] — ` +
      'raise CLEANUP_DELETE_BUDGET_PER_RUN or enable TTL policies; capacity math in docs/OPERATIONS.md'
    );
  }

  // Day key logged so operators can correlate cleanup volume with days.
  console.log(`[Worker Cleanup] growth cleanup ran for ${getCairoDateKey(now)}: idempotency=${result.idempotencyDeleted}, activityLogs=${result.activityLogsDeleted}, sessionIndex=${result.sessionIndexDeleted}, rootSessions=${result.rootSessionsDeleted}, outsideVehicles=${result.outsideVehiclesDeleted}, diaryEvents=${result.diaryEventsDeleted}`);
  return result;
}
