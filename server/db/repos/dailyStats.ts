/**
 * Daily stats repo — D1 access for the daily_stats table (Phase 2 PR 5).
 * PK (garageId, dateId) where dateId is the Cairo day key. The `limitValue`
 * column maps the Firestore field `limit` (a reserved SQL word) — the repo
 * is the only place that knows about the rename.
 */
import { decodeEpochMs, decodeJson, decodeNumber, firstRow, runStmt, type D1Db, type Row } from './rows';

export interface DailyStatsRecord {
  garageId: string;
  dateId: string;
  count: number;
  limitValue: number | null;
  revenue: number;
  reportAggregateVersion: number | null;
  report: Row | null;
  createdAt: number | null;
}

function toDailyStatsRecord(row: Row): DailyStatsRecord {
  return {
    garageId: String(row.garageId),
    dateId: String(row.dateId),
    count: decodeNumber(row, 'count'),
    limitValue: row.limitValue === null || row.limitValue === undefined ? null : Number(row.limitValue),
    revenue: row.revenue === null || row.revenue === undefined ? 0 : Number(row.revenue),
    reportAggregateVersion: row.reportAggregateVersion === null || row.reportAggregateVersion === undefined ? null : Number(row.reportAggregateVersion),
    report: decodeJson<Row>(row, 'reportJson'),
    createdAt: decodeEpochMs(row, 'createdAt')
  };
}

export async function getDailyStats(db: D1Db, garageId: string, dateId: string): Promise<DailyStatsRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM daily_stats WHERE garageId = ? AND dateId = ?', garageId, dateId);
  return row ? toDailyStatsRecord(row) : null;
}

export async function listDailyStatsRange(db: D1Db, garageId: string, fromDateId: string, toDateId: string): Promise<DailyStatsRecord[]> {
  const result = await db
    .prepare('SELECT * FROM daily_stats WHERE garageId = ? AND dateId >= ? AND dateId <= ? ORDER BY dateId ASC')
    .bind(garageId, fromDateId, toDateId)
    .all();
  return (result.results || []).map(toDailyStatsRecord);
}

/**
 * Counter bump with SQL arithmetic + upsert — concurrent check-ins both
 * land and the row is created on first touch of the day. Mirrors the
 * `set(dailyStatsRef, { ... }, { merge: true })` increments.
 */
export async function bumpDailyStats(
  db: D1Db,
  garageId: string,
  dateId: string,
  update: { countDelta: number; revenueDelta: number; limitValue?: number | null },
  now = Date.now()
): Promise<void> {
  await db.prepare(
    `INSERT INTO daily_stats (garageId, dateId, count, limitValue, revenue, createdAt)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (garageId, dateId) DO UPDATE SET
       count = MAX(0, COALESCE(count, 0) + excluded.count),
       limitValue = COALESCE(excluded.limitValue, limitValue),
       revenue = COALESCE(revenue, 0) + excluded.revenue`
  ).bind(
    garageId,
    dateId,
    update.countDelta,
    update.limitValue ?? null,
    update.revenueDelta,
    now
  ).run();
}

/** Full report write (the report aggregate) — merges the report map. */
export async function writeDailyReport(
  db: D1Db,
  garageId: string,
  dateId: string,
  report: Row,
  reportAggregateVersion: number
): Promise<number> {
  return runStmt(
    db,
    `INSERT INTO daily_stats (garageId, dateId, reportAggregateVersion, reportJson, createdAt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (garageId, dateId) DO UPDATE SET
       reportAggregateVersion = excluded.reportAggregateVersion,
       reportJson = excluded.reportJson`,
    garageId, dateId, reportAggregateVersion, JSON.stringify(report), Date.now()
  );
}
