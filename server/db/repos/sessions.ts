/**
 * Sessions repo — D1 access for the sessions + session_index tables
 * (Phase 2 PR 5).
 *
 * Phase 1 collapsed the three session collections
 * (admin_sessions, delegate_sessions, garage_sessions) into ONE table with
 * a `role` column: PK (role, uid, sessionId). session_index remains the
 * resolution index the auth middleware reads.
 *
 * Expiry is enforced by data, not by scans: non-garage queries filter on
 * lastActive + SESSION_IDLE_EXPIRY_MS, and the nightly cron deletes dead
 * rows via deactivateExpiredSessions/deleteExpiredSessionIndex. Garage
 * sessions are preserved for the owner-approved offline policy.
 */
import { decodeBool, decodeEpochMs, decodeJson, decodeString, encodeBool, firstRow, runStmt, type D1Db, type Row } from './rows';

export interface SessionRecord {
  role: string;
  uid: string;
  sessionId: string;
  entityId: string | null;
  garageId: string | null;
  displayName: string | null;
  isActive: boolean;
  lastActive: number | null;
  sessionTokenExpiresAt: number | null;
  createdAt: number | null;
  updatedAt: number | null;
  extra: Row | null;
}

export interface SessionIndexRecord {
  id: string;
  uid: string | null;
  sessionHash: string | null;
  role: string | null;
  entityCollection: string | null;
  entityId: string | null;
  garageId: string | null;
  displayName: string | null;
  isActive: boolean;
  lastActive: number | null;
  updatedAt: number | null;
  extra: Row | null;
}

function toSessionRecord(row: Row): SessionRecord {
  return {
    role: String(row.role),
    uid: String(row.uid),
    sessionId: String(row.sessionId),
    entityId: decodeString(row, 'entityId'),
    garageId: decodeString(row, 'garageId'),
    displayName: decodeString(row, 'displayName'),
    isActive: decodeBool(row, 'isActive'),
    lastActive: decodeEpochMs(row, 'lastActive'),
    sessionTokenExpiresAt: decodeEpochMs(row, 'sessionTokenExpiresAt'),
    createdAt: decodeEpochMs(row, 'createdAt'),
    updatedAt: decodeEpochMs(row, 'updatedAt'),
    extra: decodeJson<Row>(row, 'extraJson')
  };
}

function toSessionIndexRecord(row: Row): SessionIndexRecord {
  return {
    id: String(row.id),
    uid: decodeString(row, 'uid'),
    sessionHash: decodeString(row, 'sessionHash'),
    role: decodeString(row, 'role'),
    entityCollection: decodeString(row, 'entityCollection'),
    entityId: decodeString(row, 'entityId'),
    garageId: decodeString(row, 'garageId'),
    displayName: decodeString(row, 'displayName'),
    isActive: decodeBool(row, 'isActive'),
    lastActive: decodeEpochMs(row, 'lastActive'),
    updatedAt: decodeEpochMs(row, 'updatedAt'),
    extra: decodeJson<Row>(row, 'extraJson')
  };
}

export async function getSession(db: D1Db, role: string, uid: string, sessionId: string): Promise<SessionRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM sessions WHERE role = ? AND uid = ? AND sessionId = ?', role, uid, sessionId);
  return row ? toSessionRecord(row) : null;
}

export async function listSessionsForUid(db: D1Db, uid: string): Promise<SessionRecord[]> {
  const result = await db.prepare('SELECT * FROM sessions WHERE uid = ? ORDER BY lastActive DESC').bind(uid).all();
  return (result.results || []).map(toSessionRecord);
}

/**
 * Upsert mirroring the session doc write in the login routes: creating a
 * session or re-activating an existing one for the same device.
 */
export async function upsertSession(db: D1Db, session: {
  role: string;
  uid: string;
  sessionId: string;
  entityId?: string | null;
  garageId?: string | null;
  displayName?: string | null;
  isActive?: boolean;
  lastActive?: number | null;
  sessionTokenExpiresAt?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  extra?: Row | null;
}): Promise<void> {
  await db.prepare(
    `INSERT INTO sessions (role, uid, sessionId, entityId, garageId, displayName, isActive, lastActive,
       sessionTokenExpiresAt, createdAt, updatedAt, extraJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (role, uid, sessionId) DO UPDATE SET
       entityId = excluded.entityId,
       garageId = excluded.garageId,
       displayName = excluded.displayName,
       isActive = excluded.isActive,
       lastActive = excluded.lastActive,
       sessionTokenExpiresAt = excluded.sessionTokenExpiresAt,
       updatedAt = excluded.updatedAt,
       extraJson = excluded.extraJson`
  ).bind(
    session.role,
    session.uid,
    session.sessionId,
    session.entityId ?? null,
    session.garageId ?? null,
    session.displayName ?? null,
    encodeBool(session.isActive ?? true),
    session.lastActive ?? null,
    session.sessionTokenExpiresAt ?? null,
    session.createdAt ?? null,
    session.updatedAt ?? null,
    session.extra ? JSON.stringify(session.extra) : null
  ).run();
}

/**
 * Idle-window touch with the active guard in the WHERE clause: touching a
 * revoked session is a no-op (0 changes), so a login that raced a logout
 * cannot resurrect it.
 */
export async function touchSession(db: D1Db, role: string, uid: string, sessionId: string, lastActive: number): Promise<boolean> {
  const changes = await runStmt(
    db,
    'UPDATE sessions SET lastActive = ?, updatedAt = ? WHERE role = ? AND uid = ? AND sessionId = ? AND isActive = 1',
    lastActive, lastActive, role, uid, sessionId
  );
  return changes > 0;
}

export async function revokeSession(db: D1Db, role: string, uid: string, sessionId: string, now = Date.now()): Promise<number> {
  return runStmt(
    db,
    'UPDATE sessions SET isActive = 0, updatedAt = ? WHERE role = ? AND uid = ? AND sessionId = ?',
    now, role, uid, sessionId
  );
}

export async function getSessionIndex(db: D1Db, id: string): Promise<SessionIndexRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM session_index WHERE id = ?', id);
  return row ? toSessionIndexRecord(row) : null;
}

export async function upsertSessionIndex(db: D1Db, index: {
  id: string;
  uid?: string | null;
  sessionHash?: string | null;
  role?: string | null;
  entityCollection?: string | null;
  entityId?: string | null;
  garageId?: string | null;
  displayName?: string | null;
  isActive?: boolean;
  lastActive?: number | null;
  updatedAt?: number | null;
  extra?: Row | null;
}): Promise<void> {
  await db.prepare(
    `INSERT INTO session_index (id, uid, sessionHash, role, entityCollection, entityId, garageId, displayName, isActive, lastActive, updatedAt, extraJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       uid = excluded.uid,
       sessionHash = excluded.sessionHash,
       role = excluded.role,
       entityCollection = excluded.entityCollection,
       entityId = excluded.entityId,
       garageId = excluded.garageId,
       displayName = excluded.displayName,
       isActive = excluded.isActive,
       lastActive = excluded.lastActive,
       updatedAt = excluded.updatedAt,
       extraJson = excluded.extraJson`
  ).bind(
    index.id,
    index.uid ?? null,
    index.sessionHash ?? null,
    index.role ?? null,
    index.entityCollection ?? null,
    index.entityId ?? null,
    index.garageId ?? null,
    index.displayName ?? null,
    encodeBool(index.isActive ?? true),
    index.lastActive ?? null,
    index.updatedAt ?? null,
    index.extra ? JSON.stringify(index.extra) : null
  ).run();
}

/** Nightly cron: flip non-garage sessions idle past the window to inactive. */
export async function deactivateExpiredSessions(
  db: D1Db,
  idleExpiryMs: number,
  now = Date.now(),
  options: { preserveGarage?: boolean } = {},
): Promise<number> {
  const garageGuard = options.preserveGarage ? " AND role != 'garage'" : '';
  return runStmt(
    db,
    `UPDATE sessions SET isActive = 0, updatedAt = ? WHERE isActive = 1 AND lastActive IS NOT NULL AND lastActive <= ?${garageGuard}`,
    now, now - idleExpiryMs
  );
}

/**
 * Retention period for deactivated session_index rows before hard deletion.
 * This is cleanup retention (how long to keep tombstone rows for debugging),
 * NOT session lifetime. Admin and delegate session lifetime is the 24h idle
 * rule enforced by the auth middleware; garage sessions are exempt from
 * inactivity expiry. These are different concepts:
 * a session deactivated by explicit revoke/logout is kept in session_index
 * for this retention window so the deactivate → delete lifecycle is
 * observable, then hard-deleted to bound table growth.
 */
const DEACTIVATED_INDEX_RETENTION_MS = 24 * 60 * 60 * 1000;

export async function deleteExpiredSessionIndex(db: D1Db, now = Date.now(), limit?: number): Promise<number> {
  if (limit !== undefined && limit <= 0) return 0;
  const retentionCutoff = now - DEACTIVATED_INDEX_RETENTION_MS;
  if (limit === undefined) {
    return runStmt(
      db,
      'DELETE FROM session_index WHERE isActive = 0 AND lastActive IS NOT NULL AND lastActive <= ?',
      retentionCutoff
    );
  }
  return runStmt(
    db,
    `DELETE FROM session_index WHERE id IN (
       SELECT id FROM session_index
       WHERE isActive = 0 AND lastActive IS NOT NULL AND lastActive <= ?
       ORDER BY lastActive, id
       LIMIT ?
     )`,
    retentionCutoff,
    limit
  );
}
