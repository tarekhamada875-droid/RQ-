/**
 * activityLogShared — the single home for the `activity_logs` query contract.
 *
 * Audit F-9 (Phase 3, 2026-11-26): the activity_logs collection is the
 * platform's hottest collection — it absorbs every credit grant and refund
 * across the whole fleet. Two client modules (adminActivityService,
 * GarageDailyReportModal) each carried their own copy of the missing-index
 * classifier and their own error factory, on their way to drifting apart.
 *
 * PR E (wiring audit): the third consumer — the today-transactions feed in
 * vehicleService — is retired (check-out no longer writes check_out activity
 * logs; the reports fallback reads the day's daily_stats doc instead), and
 * the F-6 feed-cap parity contract went with it: TODAY_ACTIVITY_LOG_LIMIT
 * had no reader left.
 *
 * This module is the one shared home for:
 *   - `isMissingActivityLogIndexError(error)` — the single classifier that
 *     decides whether a failed activity_logs query should fall back to the
 *     compatibility shape or surface as a real error (F-9).
 *   - `makeActivityLogUnavailableError(cause)` — the single error type a
 *     caller sees when the live query and its fallback are both unavailable.
 *
 * Each consuming module keeps its own query construction and its own
 * domain-specific fallback filter (e.g. admin's `credit_grant`/شحن/تفعيل
 * filter). What is shared here is the contract that must NOT drift: the
 * classifier and the error type.
 *
 * Nothing in this file depends on React or on the Firestore SDK instance, so
 * it is safe to import from any client module or test.
 */

/**
 * Classify whether a Firestore error is the "missing composite index" case
 * that warrants the compatibility fallback query.
 *
 * Firestore raises `failed-precondition` with an index hint in the message
 * when a composite index is missing. Older SDK variants and direct REST
 * failures can surface the same condition as a plain message without the
 * code. Both paths are recognized.
 *
 * Every error that is NOT a missing-index error must surface to the caller
 * (via `makeActivityLogUnavailableError`) rather than silently degrading —
 * that is the F-9 fix for the admin copy that previously treated any error
 * as a missing index.
 */
export function isMissingActivityLogIndexError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  const code = typeof candidate.code === 'string' ? candidate.code.toLowerCase() : '';
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  return (code === 'failed-precondition' && /index/i.test(message)) ||
    /(?:requires|missing)\s+(?:a\s+|an\s+|the\s+)?(?:composite\s+)?index/i.test(message);
}

/**
 * Build the error surfaced to callers when an activity_logs query and its
 * compatibility fallback are both unavailable. The original cause is
 * preserved on `cause` for diagnostics; the `code` is stable so callers can
 * branch on it without string-matching messages.
 */
export function makeActivityLogUnavailableError(cause: unknown): Error & { code: string } {
  return Object.assign(new Error('ACTIVITY_LOGS_UNAVAILABLE', { cause }), {
    code: 'ACTIVITY_LOGS_UNAVAILABLE'
  });
}
