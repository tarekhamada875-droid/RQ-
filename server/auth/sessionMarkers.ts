import crypto from 'node:crypto';

/**
 * Session summary + one-way hashing helpers.
 *
 * C2 (owner decision 2026-11-29: one PIN may be live on several devices):
 * the entity-doc session markers (currentSessionId / activeSessionIds) and
 * their whole claim/evict machinery are retired — nothing reads or writes
 * them anymore. The device session doc is the authentication record
 * (device-doc authority, 2026-11-13 incident); the root session doc carries
 * the per-uid isActive/lastActive/sessionId that the firestore.rules 24h
 * freshness gate reads; the admin sessions screen lists device docs via
 * toSessionSummary. Legacy marker fields may still exist on stored docs;
 * they are residue and are never refreshed.
 */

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

export function toSessionSummary(sessionId: string, data: Record<string, unknown>, currentSessionId: string | undefined): SessionSummary {
  return {
    id: hashSessionId(sessionId),
    isCurrent: sessionId === currentSessionId,
    isActive: data.isActive === true,
    createdAt: serializeTimestamp(data.createdAt),
    lastActive: serializeTimestamp(data.lastActive)
  };
}
