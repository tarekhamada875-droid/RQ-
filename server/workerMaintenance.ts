/**
 * Maintained-summary helpers (pure, backend-agnostic).
 *
 * The Firestore write-side helpers (FieldValue.increment summary deltas) were
 * deleted with the Firebase erasure (PR 2 step 2): the D1 write ports maintain
 * the same counters with explicit UPDATE statements, and the nightly TTL sweep
 * runs through server/db/writePort/ttlCleanupWrites.ts. What survives is the
 * shared contract the D1 readers and writers agree on.
 */

export const MAINTAINED_SUMMARY_VERSION = 1;

export function isUsableMaintainedSummary(value: Record<string, unknown> | null | undefined, requiredFields: string[] = []): boolean {
  return Boolean(value && value.schemaVersion === MAINTAINED_SUMMARY_VERSION && value.stale !== true && requiredFields.every((field) => Number.isFinite(Number(value[field]))));
}

/**
 * Maintained count fields are updated atomically by the D1 write ports, so a
 * drifted copy can be driven below zero (e.g. a check-out landing on a
 * summary row that was already reset to 0). A negative car/entry count is
 * never meaningful. Every maintained COUNT read goes through this floor in
 * one place instead of each reader inventing its own Math.max(0, ...) — the
 * healing tool (recalculate-cars-inside) remains the way a drifted copy is
 * restored to the true count. Money fields are NOT floored here — rounding
 * corrections legitimately touch them via addMoneyRounded and they have
 * their own write path.
 */
export function readMaintainedCount(value: Record<string, unknown> | null | undefined, field: string): number {
  const n = Number(value?.[field]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
