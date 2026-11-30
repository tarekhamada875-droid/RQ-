// Audit A1 (Phase 3, 2026-11-06): import FieldValue from './firebaseAdmin'
// (not './firebaseWorkerAdmin'). In dev/tests, firebaseAdmin.ts re-exports
// the real firebase-admin SDK's FieldValue; in production, the build alias
// redirects firebaseAdmin → firebaseWorkerAdmin, so both halves come from
// the same file and the sentinel is correctly translated by FirestoreRest.
// The previous import from './firebaseWorkerAdmin' returned the sentinel
// {__op:'increment', value:n} in dev/tests, which MockFirestore persisted
// as a literal map — breaking isUsableMaintainedSummary (NaN) and forcing
// a test to paper over it by unwrapping __op.
import { adminDb, FieldValue } from './firebaseAdmin';

/**
 * Maintained-summary helpers.
 *
 * These write-side helpers update Firestore "summary" documents atomically
 * (via FieldValue.increment) so that dashboards and admin reports can read
 * O(1) counters instead of recomputing from events every time.
 *
 * Extracted from cloudflareWorker.ts to keep that file focused on
 * middleware + route registration wiring.
 */

export const MAINTAINED_SUMMARY_VERSION = 1;

export function maintainedGarageSummaryRef(garageId: string): any {
  return adminDb?.doc(`garages/${garageId}/maintained_summary/current`);
}

export function maintainedGarageDailySummaryRef(garageId: string, dateId: string): any {
  return adminDb?.doc(`garages/${garageId}/maintained_summary/daily_${dateId}`);
}

export function maintainedAdminSummaryRef(): any {
  return adminDb?.doc('admin_summary/global');
}

// The global subscriber_summary/global doc was retired on 2026-11-29:
// it had 4 write sites (subscriber add/renew/update/delete) and 0 readers,
// so every subscriber mutation paid one extra document write for nothing.
// The helpers that maintained it were removed; only the per-garage
// maintained_summary counters and the admin_summary (still read by the
// admin income view) are kept. The stale production doc, if any, can be
// deleted manually in the Firestore console.

export function writeMaintainedSummaryDelta(transaction: any, ref: any, delta: Record<string, number>, metadata: Record<string, any> = {}): void {
  if (!ref) return;
  const increments = Object.fromEntries(Object.entries(delta).map(([field, value]) => [field, FieldValue.increment(Number(value || 0))]));
  transaction.set(ref, {
    schemaVersion: MAINTAINED_SUMMARY_VERSION,
    ...increments,
    ...metadata,
    updatedAt: new Date()
  }, { merge: true });
}

export function writeMaintainedGarageDelta(transaction: any, garageId: string, delta: Record<string, number>, metadata: Record<string, any> = {}): void {
  writeMaintainedSummaryDelta(transaction, maintainedGarageSummaryRef(garageId), delta, metadata);
}

export function writeMaintainedGarageDailyDelta(transaction: any, garageId: string, dateId: string, delta: Record<string, number>): void {
  writeMaintainedSummaryDelta(transaction, maintainedGarageDailySummaryRef(garageId, dateId), delta, {
    garageId,
    dateId,
    schemaVersion: MAINTAINED_SUMMARY_VERSION
  });
}

export function writeMaintainedAdminDelta(transaction: any, delta: Record<string, number>): void {
  writeMaintainedSummaryDelta(transaction, maintainedAdminSummaryRef(), delta, { summaryScope: 'admin' });
}

export function isUsableMaintainedSummary(value: any, requiredFields: string[] = []): boolean {
  return Boolean(value && value.schemaVersion === MAINTAINED_SUMMARY_VERSION && value.stale !== true && requiredFields.every((field) => Number.isFinite(Number(value[field]))));
}

/**
 * PR D (wiring audit): maintained count fields are updated with atomic
 * FieldValue.increment deltas, so a drifted copy can be driven below zero
 * (e.g. a check-out landing on a summary doc that was already reset to 0).
 * A negative car/entry count is never meaningful, and the read budget does
 * not allow an extra read per mutation just to clamp the write server-side.
 * Every maintained COUNT read goes through this floor in one place instead
 * of each reader inventing its own Math.max(0, ...) — the healing tool
 * (recalculate-cars-inside, the survivor after the diary retirement of
 * 2026-11-30) remains the way a drifted copy is restored to the true count.
 * Money fields are NOT floored here — rounding corrections legitimately
 * touch them via addMoneyRounded and they have their own write path.
 */
export function readMaintainedCount(value: any, field: string): number {
  const n = Number(value?.[field]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
