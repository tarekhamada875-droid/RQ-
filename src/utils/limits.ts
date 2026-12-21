/**
 * src/utils/limits.ts — the client mirror of shared/domain/limits.ts.
 *
 * Whole-repo audit P0-1 (owner-approved implementation plan, 2026-11-19):
 * the client must not re-declare business limits as bare literals. These
 * values are mirrored from the server source of truth, and
 * server/domain/limits.parity.test.ts asserts the two modules stay equal —
 * a one-sided edit fails CI before it can ship.
 *
 * Package model (owner decision 2026-12-19): the credit-related limits
 * were deleted when credits were replaced by subscription packages.
 */

/** Payment wallet number maximum length, in digits. */
export const PAYMENT_WALLET_NUMBER_MAX_LENGTH = 120;

/** Admin contact phone maximum length, in digits (plus leading +). */
export const SUPPORT_PHONE_MAX_LENGTH = 20;

/** Cost grace window: a stay shorter than this is free (live preview). */
export const VEHICLE_COST_GRACE_WINDOW_MS = 5 * 60 * 1000;

/** Rate-change cooldown mirrored from shared/domain/limits.ts (30 days). */
export const RATE_CHANGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
