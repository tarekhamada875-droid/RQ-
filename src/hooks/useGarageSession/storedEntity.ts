/**
 * Persisted-entity validation — a malformed stored entity must not be
 * mistaken for a session still hydrating. Split from useGarageSession.ts
 * (F1, pure move).
 */
export const hasValidStoredEntity = (key: string): boolean => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return false;
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      typeof (value as { id?: unknown }).id !== 'string' ||
      !(value as { id: string }).id.trim()
    ) {
      localStorage.removeItem(key);
      return false;
    }
    return true;
  } catch {
    try {
      localStorage.removeItem(key);
    } catch {
      // Storage can be unavailable; fall through to the safe login path.
    }
    return false;
  }
};
