/**
 * Nightly TTL cleanup write port — the D1 counterpart of the fs
 * growth-cleanup's retention deletes for the record families that grow
 * forever: idempotency_records (dead at expiresAt — the claim statement
 * already reclaims expired keys), activity_logs (30-day rolling window,
 * expireAt stamped at write time), and rate_limits (60s financial
 * limiter windows, expiresAt stamped at write time). Sessions and
 * session_index have their own sweep (sweepExpiredSessionsD1).
 */
import { deleteExpiredActivityLogs } from '../repos/activityLogs';
import { deleteExpiredIdempotencyRecords } from '../repos/idempotency';
import { deleteExpiredRateLimits } from '../repos/rateLimits';
import type { D1Db } from '../repos/rows';
import { CleanupDeleteBudget } from './cleanupBudget';

export interface NightlyTtlCleanupResult {
  idempotencyDeleted: number;
  activityLogsDeleted: number;
  rateLimitsDeleted: number;
}

export async function runNightlyTtlCleanupD1(
  db: D1Db,
  now = Date.now(),
  budget?: CleanupDeleteBudget
): Promise<NightlyTtlCleanupResult> {
  const activeBudget = budget ?? new CleanupDeleteBudget();
  const idempotencyDeleted = await deleteExpiredIdempotencyRecords(db, now, activeBudget.currentLimit());
  activeBudget.consume(idempotencyDeleted);
  const activityLogsDeleted = await deleteExpiredActivityLogs(db, now, activeBudget.currentLimit());
  activeBudget.consume(activityLogsDeleted);
  const rateLimitsDeleted = await deleteExpiredRateLimits(db, now, activeBudget.currentLimit());
  activeBudget.consume(rateLimitsDeleted);
  return { idempotencyDeleted, activityLogsDeleted, rateLimitsDeleted };
}
