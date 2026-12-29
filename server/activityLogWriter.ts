export const ACTIVITY_LOG_TTL_DAYS = 30;
export const ACTIVITY_LOG_TTL_MS = ACTIVITY_LOG_TTL_DAYS * 24 * 60 * 60 * 1000;

export function buildActivityLogEntry(payload: Record<string, any>): Record<string, any> {
  const baseMs = extractMs(payload.timestamp) ?? Date.now();
  const expireAt = new Date(baseMs + ACTIVITY_LOG_TTL_MS);
  return { ...payload, expireAt };
}

function extractMs(timestamp: unknown): number | null {
  if (timestamp == null) return null;
  if (timestamp instanceof Date) return timestamp.getTime();
  if (typeof timestamp === 'number') return timestamp;
  if (typeof timestamp === 'object') {
    const t = timestamp as { toDate?: () => Date; toMillis?: () => number };
    if (typeof t.toDate === 'function') {
      const d = t.toDate();
      return d instanceof Date ? d.getTime() : null;
    }
    if (typeof t.toMillis === 'function' && typeof t.toMillis() === 'number') {
      return t.toMillis();
    }
  }
  return null;
}
