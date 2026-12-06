/**
 * Subscribers repo — D1 access for the subscribers table (Phase 2 PR 5).
 * Monthly subscribers are a garage subcollection: PK (garageId, id).
 * Subscription windows (startDate/endDate) stay TEXT 'YYYY-MM-DD' keys —
 * the money model compares Cairo day strings, never timestamps.
 */
import { decodeEpochMs, decodeJson, decodeString, firstRow, runStmt, type D1Db, type Row } from './rows';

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

export async function listSubscribers(db: D1Db, garageId: string): Promise<SubscriberRecord[]> {
  const result = await db.prepare('SELECT * FROM subscribers WHERE garageId = ? ORDER BY createdAt DESC').bind(garageId).all();
  return (result.results || []).map(toSubscriberRecord);
}

export async function insertSubscriber(db: D1Db, subscriber: {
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
}): Promise<void> {
  await db.prepare(
    `INSERT INTO subscribers (garageId, id, plateNumber, plateNumberRaw, startDate, endDate, status, createdAt, updatedAt, extraJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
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
  ).run();
}

/**
 * Partial update mirroring `set(..., { merge: true })` on the subscriber doc.
 */
export async function updateSubscriberFields(db: D1Db, garageId: string, subscriberId: string, fields: Row): Promise<number> {
  const columnNames = Object.keys(fields);
  if (columnNames.length === 0) return 0;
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
  return runStmt(db, `UPDATE subscribers SET ${assignments.join(', ')} WHERE garageId = ? AND id = ?`, ...params);
}

export async function deleteSubscriber(db: D1Db, garageId: string, subscriberId: string): Promise<number> {
  return runStmt(db, 'DELETE FROM subscribers WHERE garageId = ? AND id = ?', garageId, subscriberId);
}
