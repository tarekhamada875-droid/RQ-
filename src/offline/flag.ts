/**
 * Local-first feature flag — the notebook engine stays fully hidden until
 * Phase 4 flips the garage app. Default OFF; the flag exists so Phase 4 is
 * a config flip, not a code event, and so the owner can force-enable on a
 * single device for field testing.
 */

const FLAG_KEY = 'rq_local_first';

export function isLocalFirstEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

export function setLocalFirstEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(FLAG_KEY, '1');
    else localStorage.removeItem(FLAG_KEY);
  } catch {
    // Storage unavailable — the flag stays off; the app keeps the online flows.
  }
}
