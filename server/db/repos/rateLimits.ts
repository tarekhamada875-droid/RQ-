/**
 * Financial rate-limit repo — D1 access for the rate_limits table. The
 * D1 counterpart of consumeWorkerFinancialRateLimit in cloudflareWorker.ts,
 * which used a Firestore transaction per financial request (the last
 * Firebase read on every money-path route; on the flipped Worker the
 * frozen Firestore read threw and every financial route returned 503
 * RATE_LIMITER_UNAVAILABLE).
 *
 * Same observable contract as the fs version: fixed 60s window per actor
 * key, the first hit opens the window with count 1, requests while
 * count < max are allowed and increment, at max the window denies until
 * resetAt passes. The whole decision is one atomic upsert: D1 serializes
 * writes to the same row, so the PRIMARY KEY conflict replaces the fs
 * transaction's conflict retry. Allowed = the post-upsert count is still
 * within the cap (denied requests keep counting past the cap, pinned by
 * the resetAt window, exactly where the fs version left count at max).
 */
import type { D1Db } from './rows';

export const FINANCIAL_RATE_LIMIT_WINDOW_MS = 60_000;
export const FINANCIAL_RATE_LIMIT_MAX_REQUESTS = 30;

export async function consumeFinancialRateLimit(
  db: D1Db,
  key: string,
  now = Date.now(),
  windowMs = FINANCIAL_RATE_LIMIT_WINDOW_MS,
  maxRequests = FINANCIAL_RATE_LIMIT_MAX_REQUESTS
): Promise<boolean> {
  const id = `fin:${key}`;
  const result = await db.prepare(
    `INSERT INTO rate_limits (id, count, resetAt, expiresAt)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       count = CASE WHEN rate_limits.resetAt <= ? THEN 1 ELSE rate_limits.count + 1 END,
       resetAt = CASE WHEN rate_limits.resetAt <= ? THEN ? ELSE rate_limits.resetAt END,
       expiresAt = CASE WHEN rate_limits.resetAt <= ? THEN ? ELSE rate_limits.expiresAt END
     RETURNING count`
  ).bind(
    id,
    1,
    now + windowMs,
    now + windowMs,
    now,
    now,
    now + windowMs,
    now,
    now + windowMs
  ).first();
  const count = Number((result as Record<string, unknown> | null)?.count ?? 1);
  return count <= maxRequests;
}

export async function deleteExpiredRateLimits(db: D1Db, now = Date.now(), limit?: number): Promise<number> {
  if (limit !== undefined && limit <= 0) return 0;
  if (limit === undefined) {
    const result = await db.prepare('DELETE FROM rate_limits WHERE expiresAt <= ?').bind(now).run();
    return Number(result?.meta?.changes ?? 0);
  }
  const result = await db.prepare(
    `DELETE FROM rate_limits WHERE id IN (
       SELECT id FROM rate_limits
       WHERE expiresAt <= ?
       ORDER BY expiresAt, id
       LIMIT ?
     )`
  ).bind(now, limit).run();
  return Number(result?.meta?.changes ?? 0);
}
