/**
 * Nightly TTL cleanup write port — the D1 counterpart of the fs
 * growth-cleanup's retention deletes for the two record families that grow
 * forever: idempotency_records (dead at expiresAt — the claim statement
 * already reclaims expired keys) and activity_logs (30-day rolling window,
 * expireAt stamped at write time). Sessions and session_index have their
 * own sweep (sweepExpiredSessionsD1).
 */
import { deleteExpiredActivityLogs } from '../repos/activityLogs';
import { deleteExpiredIdempotencyRecords } from '../repos/idempotency';
import type { D1Db } from '../repos/rows';

export interface NightlyTtlCleanupResult {
  idempotencyDeleted: number;
  activityLogsDeleted: number;
}

export async function runNightlyTtlCleanupD1(db: D1Db, now = Date.now()): Promise<NightlyTtlCleanupResult> {
  const idempotencyDeleted = await deleteExpiredIdempotencyRecords(db, now);
  const activityLogsDeleted = await deleteExpiredActivityLogs(db, now);
  return { idempotencyDeleted, activityLogsDeleted };
}
