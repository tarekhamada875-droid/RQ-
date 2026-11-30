import crypto from 'node:crypto';

export type SessionMarkerData = Readonly<{ currentSessionId?: unknown; activeSessionIds?: unknown }>;

/**
 * C2 (owner decision 2026-11-29: one PIN may be live on several devices):
 * the single-device claim/evict machinery is gone. Nothing reads or maintains
 * the entity-doc session markers anymore; the remaining helpers here exist
 * only so the release paths stop writing them and legacy stored arrays stay
 * readable until the retirement sweep. The device session doc is the
 * authentication record (device-doc authority, 2026-11-13 incident).
 */
const MAX_ACTIVE_SESSION_IDS = 500;

export type SessionSummary = Readonly<{
  id: string;
  isCurrent: boolean;
  isActive: boolean;
  createdAt: string | null;
  lastActive: string | null;
}>;

function serializeTimestamp(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'object' && value !== null && 'toDate' in value && typeof value.toDate === 'function') {
    const date = value.toDate();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
  }
  const date = value instanceof Date ? value : new Date(String(value));
  return !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

export function hashSessionId(sessionId: string): string {
  return crypto.createHash('sha256').update(sessionId).digest('hex');
}

export function activeSessionIds(data: SessionMarkerData): string[] {
  const values = Array.isArray(data.activeSessionIds)
    ? data.activeSessionIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : [];
  if (typeof data.currentSessionId === 'string' && data.currentSessionId.length > 0) values.push(data.currentSessionId);
  return [...new Set(values)].slice(-MAX_ACTIVE_SESSION_IDS);
}

export function removeActiveSession(data: SessionMarkerData, sessionId: string): string[] {
  return activeSessionIds(data).filter((value) => value !== sessionId);
}

export function toSessionSummary(sessionId: string, data: Record<string, unknown>, currentSessionId: string | undefined): SessionSummary {
  return {
    id: hashSessionId(sessionId),
    isCurrent: sessionId === currentSessionId,
    isActive: data.isActive === true,
    createdAt: serializeTimestamp(data.createdAt),
    lastActive: serializeTimestamp(data.lastActive)
  };
}
