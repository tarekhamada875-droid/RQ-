/**
 * Activity logs repo — D1 access for the activity_logs table (Phase 2 PR 5).
 * TTL is index-driven: `idx_activity_expire` makes the nightly expiry
 * delete a straight index scan (the migration plan's replacement for the
 * Firestore expireAt scan logic).
 */
import { decodeEpochMs, decodeJson, decodeString, firstRow, runStmt, type D1Db, type D1PreparedStatement, type Row } from './rows';
import { ACTIVITY_LOG_DOC_SPEC, rowToDoc } from '../docShape';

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

export interface ActivityLogInput {
  id: string;
  garageId?: string | null;
  actionType?: string | null;
  actorUid?: string | null;
  actorRole?: string | null;
  timestamp?: number | null;
  expireAt?: number | null;
  payload?: Row | null;
  createdAt?: number | null;
}

export function insertActivityLogStmt(db: D1Db, log: ActivityLogInput, guard?: { sql: string; params: unknown[] }): D1PreparedStatement {
  const values = [
    log.id,
    log.garageId ?? null,
    log.actionType ?? null,
    log.actorUid ?? null,
    log.actorRole ?? null,
    log.timestamp ?? null,
    log.expireAt ?? null,
    log.payload ? JSON.stringify(log.payload) : null,
    log.createdAt ?? Date.now()
  ];
  if (guard) {
    return db.prepare(
      `INSERT INTO activity_logs (id, garageId, actionType, actorUid, actorRole, timestamp, expireAt, payloadJson, createdAt)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`
    ).bind(...values, ...guard.params);
  }
  return db.prepare(
    `INSERT INTO activity_logs (id, garageId, actionType, actorUid, actorRole, timestamp, expireAt, payloadJson, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(...values);
}

export async function insertActivityLog(db: D1Db, log: ActivityLogInput): Promise<void> {
  await insertActivityLogStmt(db, log).run();
}

export async function listActivityByGarage(db: D1Db, garageId: string, limit = 50): Promise<ActivityLogRecord[]> {
  const result = await db
    .prepare('SELECT * FROM activity_logs WHERE garageId = ? ORDER BY timestamp DESC LIMIT ?')
    .bind(garageId, limit)
    .all();
  return (result.results || []).map(toActivityLogRecord);
}

/** Nightly cron TTL delete — backed by idx_activity_expire. */
export async function deleteExpiredActivityLogs(db: D1Db, now = Date.now(), limit?: number): Promise<number> {
  if (limit !== undefined && limit <= 0) return 0;
  if (limit === undefined) {
    return runStmt(db, 'DELETE FROM activity_logs WHERE expireAt IS NOT NULL AND expireAt <= ?', now);
  }
  return runStmt(
    db,
    `DELETE FROM activity_logs WHERE id IN (
       SELECT id FROM activity_logs
       WHERE expireAt IS NOT NULL AND expireAt <= ?
       ORDER BY expireAt, id
       LIMIT ?
     )`,
    now,
    limit
  );
}

export async function countActivityLogs(db: D1Db, garageId: string): Promise<number> {
  const row = await firstRow(db, 'SELECT COUNT(*) AS n FROM activity_logs WHERE garageId = ?', garageId);
  return row ? Number(row.n) : 0;
}

// ── Read-port helpers (Phase 3 PR 6) — return Firestore doc shapes ──────────

export interface ActivityLogsPage {
  docs: Array<Row & { id: string }>;
  hasMore: boolean;
}

/**
 * Paginated logs for one garage day, ordered (timestamp DESC, id DESC) — the
 * same cursor contract as the Firestore `orderBy('timestamp','desc')
 * .orderBy('__name__','desc')` page. Without a cursor this also serves the
 * 'latest' mode (limit 200, no pagination).
 */
export async function listActivityLogsInRange(
  db: D1Db,
  garageId: string,
  startMs: number,
  endMs: number,
  pageSize: number,
  cursor: { timestamp: number; id: string } | null
): Promise<ActivityLogsPage> {
  const params: unknown[] = [garageId, startMs, endMs];
  let where = 'WHERE garageId = ? AND timestamp >= ? AND timestamp < ?';
  if (cursor) {
    where += ' AND ((timestamp < ?) OR (timestamp = ? AND id < ?))';
    params.push(cursor.timestamp, cursor.timestamp, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM activity_logs ${where} ORDER BY timestamp DESC, id DESC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, ACTIVITY_LOG_DOC_SPEC) })),
    hasMore
  };
}

/** The credit-grant-logs/latest door: single newest log of one action type. */
export async function latestActivityLogByActionType(
  db: D1Db,
  garageId: string,
  actionType: string
): Promise<(Row & { id: string }) | null> {
  const row = await firstRow(
    db,
    'SELECT * FROM activity_logs WHERE garageId = ? AND actionType = ? ORDER BY timestamp DESC LIMIT 1',
    garageId, actionType
  );
  return row ? { id: String(row.id), ...rowToDoc(row, ACTIVITY_LOG_DOC_SPEC) } : null;
}
