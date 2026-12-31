export const SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const SESSION_IDLE_EXPIRY_MS = SESSION_TIMEOUT_MS;
export const SESSION_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function isGarageSessionRole(role: string | null | undefined): boolean {
  return role === 'garage';
}

export function sessionIdleExpiryMsForRole(
  role: string | null | undefined,
  fallbackMs: number = SESSION_IDLE_EXPIRY_MS,
): number | null {
  return isGarageSessionRole(role) ? null : fallbackMs;
}
