import { safeDate, type DateInput } from './dates';
import { RATE_CHANGE_COOLDOWN_MS } from '../../shared/domain/limits';

/**
 * Business-rule helpers that don't fit a more specific domain module.
 */

/**
 * Business Rule: Garage rates (hourly / overnight) can only be modified once every 30 days.
 */
export const canChangeGarageRates = (garage: { lastRateChangeDate?: DateInput } | null | undefined): { allowed: boolean; daysRemaining: number; nextAllowedDate: Date | null } => {
  if (!garage?.lastRateChangeDate) {
    return { allowed: true, daysRemaining: 0, nextAllowedDate: null };
  }

  const lastChange = safeDate(garage.lastRateChangeDate);
  if (isNaN(lastChange.getTime())) {
    return { allowed: true, daysRemaining: 0, nextAllowedDate: null };
  }

  const now = Date.now();
  const diffMs = now - lastChange.getTime();
  if (diffMs < RATE_CHANGE_COOLDOWN_MS) {
    const remainingMs = RATE_CHANGE_COOLDOWN_MS - diffMs;
    const daysRemaining = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
    const nextAllowedDate = new Date(lastChange.getTime() + RATE_CHANGE_COOLDOWN_MS);
    return { allowed: false, daysRemaining: Math.max(1, daysRemaining), nextAllowedDate };
  }

  return { allowed: true, daysRemaining: 0, nextAllowedDate: null };
};
