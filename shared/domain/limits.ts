/**
 * shared/domain/limits.ts — the single source of business limits.
 *
 * Whole-repo audit P0-1 (owner-approved implementation plan, 2026-11-19):
 * these numbers were duplicated as bare literals across client and server
 * files. Duplicated knowledge is what drifts apart over time, so every
 * limit now lives here exactly once.
 *
 * The client mirrors the values in src/utils/limits.ts, and
 * server/domain/limits.parity.test.ts asserts the two sides stay equal.
 *
 * Package model (owner decision 2026-12-19): the credit-related limits
 * were deleted when credits were replaced by subscription packages.
 */

/** Payment wallet number maximum length, in digits. */
export const PAYMENT_WALLET_NUMBER_MAX_LENGTH = 120;

/** Admin contact phone maximum length, in digits (plus leading +). */
export const SUPPORT_PHONE_MAX_LENGTH = 20;

/**
 * Cost grace window: a stay shorter than this costs 0 EGP (protection
 * against accidental instant check-ins). Applied inside
 * shared/domain/vehicleCost.ts and mirrored as the live cost preview in
 * src/utils/cost.ts.
 */
export const VEHICLE_COST_GRACE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Rate-change cooldown: garage hourly/overnight prices can be modified at
 * most once every 30 days. Enforced by the garage-update write door; the
 * client mirrors it for the admin UI's remaining-days preview
 * (src/utils/businessRules.ts).
 */
export const RATE_CHANGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
