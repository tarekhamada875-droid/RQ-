/**
 * Local-first feature flag — the notebook engine runs the garage gate
 * (Phase 4b: the flip).
 *
 * Default ON for garages: every consumer of this flag is a garage-only
 * screen (check-in/out/delete, plate lookup, online moments), so admin and
 * delegate apps are untouched by construction. A garage phone can still be
 * forced back to the old online-only flow with the kill switch
 * (localStorage rq_local_first = '0') — a config escape, not a redeploy.
 *
 * Scope guard: only CREDIT-BALANCE garages actually go local-first (they
 * are the ones who can cut their wallet into a chip box). That gate lives
 * with the consumers via isPrepaidGarage — a monthly-subscription garage
 * has no chips, so the flag alone must never move it off the server flow.
 */

const FLAG_KEY = 'rq_local_first';
import type { Garage } from '../types';

export function isLocalFirstEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    return localStorage.getItem(FLAG_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setLocalFirstEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.removeItem(FLAG_KEY);
    else localStorage.setItem(FLAG_KEY, '0');
  } catch {
    // Storage unavailable — the default state stands.
  }
}

/**
 * Same formula the dashboard uses for its credit UI (prepaidCreditsEnabled):
 * a declared prepaid billing model, or any garage carrying a credit number.
 * Subscription garages keep today's online-only flow.
 */
export function isPrepaidGarage(garage: Pick<Garage, 'billingModel' | 'credits'> | null | undefined): boolean {
  if (!garage) return false;
  return garage.billingModel === 'prepaid_credits' || typeof garage.credits === 'number';
}
