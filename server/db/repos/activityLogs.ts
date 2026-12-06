/**
 * Activity logs repo — D1 access for the activity_logs table (Phase 2 PR 5).
 * TTL is index-driven: `idx_activity_expire` makes the nightly expiry
 * delete a straight index scan (the migration plan's replacement for the
 * Firestore expireAt scan logic).
 */
import { decodeEpochMs, decodeJson, decodeString, firstRow, runStmt, type D1Db, type Row } from './rows';

export interface ActivityLogRecord {
  id: string;
  garageId: string | null;
  actionType: string | null;
  actorUid: string | null;
  actorRole: string | null;
  timestamp: number | null;
  expireAt: number | null;
  payload: Row | null;
  createdAt: number | null;
}

function toActivityLogRecord(row: Row): ActivityLogRecord {
  return {
    id: String(row.id),
    garageId: decodeString(row, 'garageId'),
    actionType: decodeString(row, 'actionType'),
    actorUid: decodeString(row, 'actorUid'),
    actorRole: decodeString(row, 'actorRole'),
    timestamp: decodeEpochMs(row, 'timestamp'),
    expireAt: decodeEpochMs(row, 'expireAt'),
    payload: decodeJson<Row>(row, 'payloadJson'),
    createdAt: decodeEpochMs(row, 'createdAt')
  };
}

export async function insertActivityLog(db: D1Db, log: {
  id: string;
  garageId?: string | null;
  actionType?: string | null;
  actorUid?: string | null;
  actorRole?: string | null;
  timestamp?: number | null;
  expireAt?: number | null;
  payload?: Row | null;
  createdAt?: number | null;
}): Promise<void> {
  await db.prepare(
    `INSERT INTO activity_logs (id, garageId, actionType, actorUid, actorRole, timestamp, expireAt, payloadJson, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    log.id,
    log.garageId ?? null,
    log.actionType ?? null,
    log.actorUid ?? null,
    log.actorRole ?? null,
    log.timestamp ?? null,
    log.expireAt ?? null,
    log.payload ? JSON.stringify(log.payload) : null,
    log.createdAt ?? Date.now()
  ).run();
}

export async function listActivityByGarage(db: D1Db, garageId: string, limit = 50): Promise<ActivityLogRecord[]> {
  const result = await db
    .prepare('SELECT * FROM activity_logs WHERE garageId = ? ORDER BY timestamp DESC LIMIT ?')
    .bind(garageId, limit)
    .all();
  return (result.results || []).map(toActivityLogRecord);
}

/** Nightly cron TTL delete — backed by idx_activity_expire. */
export async function deleteExpiredActivityLogs(db: D1Db, now = Date.now()): Promise<number> {
  return runStmt(db, 'DELETE FROM activity_logs WHERE expireAt IS NOT NULL AND expireAt <= ?', now);
}

export async function countActivityLogs(db: D1Db, garageId: string): Promise<number> {
  const row = await firstRow(db, 'SELECT COUNT(*) AS n FROM activity_logs WHERE garageId = ?', garageId);
  return row ? Number(row.n) : 0;
}
