/**
 * Subscribers repo — D1 access for the subscribers table (Phase 2 PR 5).
 * Monthly subscribers are a garage subcollection: PK (garageId, id).
 * Subscription windows (startDate/endDate) stay TEXT 'YYYY-MM-DD' keys —
 * the money model compares Cairo day strings, never timestamps.
 */
import { decodeEpochMs, decodeJson, decodeString, firstRow, type D1Db, type D1PreparedStatement, type D1Guard, type Row } from './rows';
import { SUBSCRIBER_DOC_SPEC, rowToDoc } from '../docShape';

export interface SubscriberRecord {
  garageId: string;
  id: string;
  plateNumber: string | null;
  plateNumberRaw: string | null;
  startDate: string | null;
  endDate: string | null;
  status: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  extra: Row | null;
  raw: Row;
}

function toSubscriberRecord(row: Row): SubscriberRecord {
  return {
    garageId: String(row.garageId),
    id: String(row.id),
    plateNumber: decodeString(row, 'plateNumber'),
    plateNumberRaw: decodeString(row, 'plateNumberRaw'),
    startDate: decodeString(row, 'startDate'),
    endDate: decodeString(row, 'endDate'),
    status: decodeString(row, 'status'),
    createdAt: decodeEpochMs(row, 'createdAt'),
    updatedAt: decodeEpochMs(row, 'updatedAt'),
    extra: decodeJson<Row>(row, 'extraJson'),
    raw: row
  };
}

export async function getSubscriber(db: D1Db, garageId: string, subscriberId: string): Promise<SubscriberRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM subscribers WHERE garageId = ? AND id = ?', garageId, subscriberId);
  return row ? toSubscriberRecord(row) : null;
}

/**
 * The check-in path's subscriber-authority lookup: find the subscriber doc
 * for a plate (raw first — that's the doc id — then the normalized number).
 * Mirrors lookupSubscriber in the Firestore routes.
 */
export async function lookupSubscriberByPlate(
  db: D1Db,
  garageId: string,
  plate: { plateRaw: string; plateNumber: string }
): Promise<SubscriberRecord | null> {
  const byRaw = await firstRow(
    db,
    'SELECT * FROM subscribers WHERE garageId = ? AND plateNumberRaw = ? LIMIT 1',
    garageId, plate.plateRaw
  );
  if (byRaw) return toSubscriberRecord(byRaw);
  const byNumber = await firstRow(
    db,
    'SELECT * FROM subscribers WHERE garageId = ? AND plateNumber = ? LIMIT 1',
    garageId, plate.plateNumber
  );
  return byNumber ? toSubscriberRecord(byNumber) : null;
}

export interface SubscriberInsert {
  garageId: string;
  id: string;
  plateNumber?: string | null;
  plateNumberRaw?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  status?: string | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  extra?: Row | null;
}

export function insertSubscriberStmt(db: D1Db, subscriber: SubscriberInsert, guard?: D1Guard): D1PreparedStatement {
  const values = [
    subscriber.garageId,
    subscriber.id,
    subscriber.plateNumber ?? null,
    subscriber.plateNumberRaw ?? null,
    subscriber.startDate ?? null,
    subscriber.endDate ?? null,
    subscriber.status ?? null,
    subscriber.createdAt ?? null,
    subscriber.updatedAt ?? null,
    subscriber.extra ? JSON.stringify(subscriber.extra) : null
  ];
  if (guard) {
    return db.prepare(
      `INSERT INTO subscribers (garageId, id, plateNumber, plateNumberRaw, startDate, endDate, status, createdAt, updatedAt, extraJson)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`
    ).bind(...values, ...guard.params);
  }
  return db.prepare(
    `INSERT INTO subscribers (garageId, id, plateNumber, plateNumberRaw, startDate, endDate, status, createdAt, updatedAt, extraJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(...values);
}

export async function insertSubscriber(db: D1Db, subscriber: SubscriberInsert): Promise<void> {
  await insertSubscriberStmt(db, subscriber).run();
}

/**
 * Partial update mirroring `set(..., { merge: true })` on the subscriber doc.
 */
export function updateSubscriberFieldsStmt(
  db: D1Db,
  garageId: string,
  subscriberId: string,
  fields: Row,
  guard?: D1Guard
): D1PreparedStatement {
  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of Object.entries(fields)) {
    assignments.push(`${column} = ?`);
    params.push(
      /Json$/.test(column)
        ? value === undefined || value === null ? null : JSON.stringify(value)
        : typeof value === 'boolean'
          ? value ? 1 : 0
          : value instanceof Date
            ? value.getTime()
            : value === undefined ? null : value
    );
  }
  params.push(garageId, subscriberId);
  const where = guard ? ` AND ${guard.sql}` : '';
  if (guard) params.push(...guard.params);
  return db.prepare(`UPDATE subscribers SET ${assignments.join(', ')} WHERE garageId = ? AND id = ?${where}`).bind(...params);
}

/** Partial update mirroring `set(..., { merge: true })`. */
export async function updateSubscriberFields(db: D1Db, garageId: string, subscriberId: string, fields: Row): Promise<number> {
  if (Object.keys(fields).length === 0) return 0;
  const result = await updateSubscriberFieldsStmt(db, garageId, subscriberId, fields).run();
  return result.meta.changes ?? 0;
}

export function deleteSubscriberStmt(db: D1Db, garageId: string, subscriberId: string, guard?: D1Guard): D1PreparedStatement {
  const where = guard ? ` AND ${guard.sql}` : '';
  return db.prepare(`DELETE FROM subscribers WHERE garageId = ? AND id = ?${where}`)
    .bind(garageId, subscriberId, ...(guard?.params ?? []));
}

export async function deleteSubscriber(db: D1Db, garageId: string, subscriberId: string): Promise<number> {
  const result = await deleteSubscriberStmt(db, garageId, subscriberId).run();
  return result.meta.changes ?? 0;
}

// ── Read-port helpers (Phase 3 PR 6) — return Firestore doc shapes ──────────

export interface SubscribersPage {
  docs: Array<Row & { id: string }>;
  hasMore: boolean;
}

/** Paginated subscriber list for one garage, ordered (createdAt DESC, id DESC). */
export async function listSubscribersPage(
  db: D1Db,
  garageId: string,
  pageSize: number,
  cursor: { createdAt: number; id: string } | null
): Promise<SubscribersPage> {
  const params: unknown[] = [garageId];
  let where = 'WHERE garageId = ?';
  if (cursor) {
    where += ' AND ((createdAt < ?) OR (createdAt = ? AND id < ?))';
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM subscribers ${where} ORDER BY createdAt DESC, id DESC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, SUBSCRIBER_DOC_SPEC) })),
    hasMore
  };
}

/** The by-plate BFF door: single doc lookup by the raw plate. */
export async function getSubscriberDocByPlateRaw(
  db: D1Db,
  garageId: string,
  plateRaw: string
): Promise<(Row & { id: string }) | null> {
  const row = await firstRow(
    db,
    'SELECT * FROM subscribers WHERE garageId = ? AND plateNumberRaw = ? LIMIT 1',
    garageId, plateRaw
  );
  return row ? { id: String(row.id), ...rowToDoc(row, SUBSCRIBER_DOC_SPEC) } : null;
}

// ── Notebook subscriber synchronization helpers ─────────────────────────────
// Full snapshots use COALESCE(updatedAt, createdAt) so legacy rows without a
// stamped updatedAt still appear. Event-cursor pages below use the event
// ledger's database row order instead of wall-clock timestamps. This relies
// on primary-only D1 access; read replication requires session bookmarks.

export interface SubscribersChangedPage {
  docs: Array<Row & { id: string }>;
  hasMore: boolean;
}

/** Paginated subscribers changed after `sinceMs`, ordered (changedAt ASC, id ASC). */
export async function listSubscribersChangedPage(
  db: D1Db,
  garageId: string,
  sinceMs: number,
  pageSize: number,
  cursor: { changedAt: number; id: string } | null
): Promise<SubscribersChangedPage> {
  const params: unknown[] = [garageId, sinceMs];
  let where = 'WHERE garageId = ? AND COALESCE(updatedAt, createdAt) > ?';
  if (cursor) {
    where += ' AND ((COALESCE(updatedAt, createdAt) > ?) OR (COALESCE(updatedAt, createdAt) = ? AND id > ?))';
    params.push(cursor.changedAt, cursor.changedAt, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM subscribers ${where} ORDER BY COALESCE(updatedAt, createdAt) ASC, id ASC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, SUBSCRIBER_DOC_SPEC) })),
    hasMore
  };
}

/** O(1) active-subscriber count for one garage — the phone's reconciliation check. */
export async function countSubscribers(db: D1Db, garageId: string): Promise<number> {
  const row = await firstRow(db, 'SELECT COUNT(*) AS n FROM subscribers WHERE garageId = ?', garageId);
  return Number(row?.n ?? 0);
}

export interface SubscriberEventChange {
  eventRowId: number;
  eventId: string;
  eventType: string;
  aggregateId: string;
  subscriber: (Row & { id: string }) | null;
}

export interface SubscriberEventPage {
  docs: SubscriberEventChange[];
  hasMore: boolean;
  lastEventRowId: number | null;
}

export async function listSubscriberEventsPage(
  db: D1Db,
  garageId: string,
  afterRowId: number,
  pageSize: number
): Promise<SubscriberEventPage> {
  const result = await db.prepare(
    `SELECT e.rowid AS eventRowId, e.eventId, e.eventType, e.aggregateId, s.*
     FROM events e
     LEFT JOIN subscribers s ON s.garageId = e.garageId AND s.id = e.aggregateId
     WHERE e.garageId = ? AND e.aggregateType = 'subscriber' AND e.rowid > ?
     ORDER BY e.rowid ASC
     LIMIT ?`
  ).bind(garageId, afterRowId, pageSize + 1).all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => {
      const { eventRowId, eventId, eventType, aggregateId, ...subscriberRow } = row;
      const subscriber = subscriberRow.id === null || subscriberRow.id === undefined
        ? null
        : { id: String(subscriberRow.id), ...rowToDoc(subscriberRow, SUBSCRIBER_DOC_SPEC) };
      return {
        eventRowId: Number(eventRowId),
        eventId: String(eventId),
        eventType: String(eventType),
        aggregateId: String(aggregateId),
        subscriber
      };
    }),
    hasMore,
    lastEventRowId: pageRows.length > 0 ? Number(pageRows[pageRows.length - 1].eventRowId) : null
  };
}
