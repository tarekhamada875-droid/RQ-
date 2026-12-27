/**
 * Subscription packages — the single source of truth for the package model
 * (owner decision 2026-12-19): garages buy TIME, not credits. A package is
 * {name, days, priceEgp, availableToDelegates}; the
 * admin defines the catalog in the panel, and activating a package for a
 * garage extends `garages.packageEndsAt`.
 *
 * Money rule: only the SERVER writes package state. The garage's phone
 * learns one immutable fact — the expiry date — and enforces it offline by
 * itself. No balance lives on the phone, so the double-count bug class is
 * structurally impossible.
 */

import { getCairoDayBounds } from '../projections';
import { getCairoDateKey } from '../../shared/domain/cairoDate';
import type { ErrorLike } from '../errors';

export interface PackageDef {
  id: string;
  name: string;
  days: number;
  priceEgp: number;
  availableToDelegates: boolean;
  golden?: boolean;
}

export const PACKAGES_MAX_COUNT = 20;
export const PACKAGE_NAME_MAX_LENGTH = 60;
export const PACKAGE_DAYS_MIN = 1;
export const PACKAGE_DAYS_MAX = 3650;
export const PACKAGE_PRICE_MAX_EGP = 1_000_000;

/**
 * Referral rewards (owner decision 2026-12-17), both granted by the server
 * at sale time:
 *   * Garage referrer: every REFERRAL_REWARD_DAYS_PER paid days a nominated
 *     garage buys (after the nomination was set) earn the referrer 1 free day,
 *     stacked onto its expiry like a renewal.
 *   * Delegate bonus: every DELEGATE_BONUS_STEP_EGP a delegate-created garage
 *     spends pays that delegate DELEGATE_BONUS_EGP — the delegate's only
 *     earning, accumulated in the unsettled pot the settle flow pays out.
 */
export const REFERRAL_REWARD_DAYS_PER = 10;
export const DELEGATE_BONUS_STEP_EGP = 400;
export const DELEGATE_BONUS_EGP = 50;

/** The free trial stamped onto a new admin-created garage: 2 days, price 0 (owner decision 2026-12-17). */
export const TRIAL_PACKAGE: PackageDef = {
  id: 'trial_2d',
  name: 'تجربة مجانية',
  days: 2,
  priceEgp: 0,
  availableToDelegates: false
};

function toValidDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  return null;
}

/**
 * The first millisecond NOT covered by the package: the Cairo midnight that
 * starts the day after the last covered day. Expiry lands at end of day,
 * never a weird mid-day cutoff (owner decision).
 */
export function packageExpiryFrom(baseMs: number, days: number): number {
  const coveredUntil = baseMs + days * 24 * 60 * 60 * 1000;
  const dayKey = getCairoDateKey(new Date(coveredUntil));
  const { start: nextDayStart } = getCairoDayBounds(dayKey);
  return nextDayStart.getTime();
}

/** Whole days remaining until expiry (0 when expired). */
export function packageDaysRemaining(packageEndsAt: unknown, now: number = Date.now()): number {
  const end = toValidDate(packageEndsAt);
  if (!end) return 0;
  return Math.max(0, Math.ceil((end.getTime() - now) / (24 * 60 * 60 * 1000)));
}

/** A package is alive while now < packageEndsAt (end-of-day expiry). */
export function isPackageActive(packageEndsAt: unknown, now: number = Date.now()): boolean {
  const end = toValidDate(packageEndsAt);
  return end !== null && end.getTime() > now;
}

/**
 * Renewal stacking (owner decision): renewing BEFORE expiry stacks the new
 * days on top of the remaining time — no waste. Renewing after expiry (or a
 * garage with no package) starts from now.
 */
export function nextPackageExpiry(currentEndsAt: unknown, days: number, now: number = Date.now()): number {
  const current = toValidDate(currentEndsAt);
  const base = current && current.getTime() > now ? current.getTime() : now;
  return packageExpiryFrom(base, days);
}

/** Parses and validates a whole catalog from the admin panel. Throws Error with a code. */
export function parsePackageCatalog(
  input: unknown,
  options: { allowRetiredCommissionFields?: boolean } = {}
): PackageDef[] {
  if (!Array.isArray(input)) throw Object.assign(new Error('PACKAGES_MUST_BE_LIST'), { code: 'PACKAGES_MUST_BE_LIST' });
  if (input.length > PACKAGES_MAX_COUNT) throw Object.assign(new Error('TOO_MANY_PACKAGES'), { code: 'TOO_MANY_PACKAGES' });
  const seenIds = new Set<string>();
  return input.map((raw, index) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const retiredCommissionField = options.allowRetiredCommissionFields
      ? undefined
      : ['delegateCommissionEgp', 'commissionEgp'].find((field) => item[field] !== undefined);
    if (retiredCommissionField) {
      throw Object.assign(new Error('INVALID_PACKAGE_COMMISSION'), { code: 'INVALID_PACKAGE_COMMISSION', index, field: retiredCommissionField });
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > PACKAGE_NAME_MAX_LENGTH) {
      throw Object.assign(new Error('INVALID_PACKAGE_NAME'), { code: 'INVALID_PACKAGE_NAME', index });
    }
    const days = Number(item.days);
    if (!Number.isInteger(days) || days < PACKAGE_DAYS_MIN || days > PACKAGE_DAYS_MAX) {
      throw Object.assign(new Error('INVALID_PACKAGE_DAYS'), { code: 'INVALID_PACKAGE_DAYS', index });
    }
    const priceEgp = Number(item.priceEgp);
    if (!Number.isFinite(priceEgp) || priceEgp < 0 || priceEgp > PACKAGE_PRICE_MAX_EGP) {
      throw Object.assign(new Error('INVALID_PACKAGE_PRICE'), { code: 'INVALID_PACKAGE_PRICE', index });
    }
    let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 40) : '';
    if (!id) id = `pkg_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (seenIds.has(id)) throw Object.assign(new Error('DUPLICATE_PACKAGE_ID'), { code: 'DUPLICATE_PACKAGE_ID', index });
    seenIds.add(id);
    return {
      id,
      name,
      days,
      priceEgp: Math.round(priceEgp * 100) / 100,
      availableToDelegates: item.availableToDelegates !== false,
      // Only include `golden` when set, so existing stored catalogs (which
      // have no such field) round-trip byte-for-byte unchanged.
      ...(item.golden === true ? { golden: true } : {})
    } satisfies PackageDef;
  });
}

export function parsePackageCatalogJson(json: unknown): PackageDef[] {
  if (typeof json !== 'string' || !json.trim()) return [];
  try {
    return parsePackageCatalog(JSON.parse(json), { allowRetiredCommissionFields: true });
  } catch (error: unknown) {
    if ((error as ErrorLike | null | undefined)?.code) throw error;
    return [];
  }
}
