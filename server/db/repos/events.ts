/**
 * Events repo — D1 access for the events table (Phase 3 PR 7).
 *
 * The money-note event ledger (owner decision D5): subscriber lifecycle,
 * delegate settlements, commissions, package activations. The D1 insert
 * mirrors server/events.ts recordDomainEventInTransaction byte-for-byte on
 * the envelope — same eventId shape, same validation, same redaction — so
 * event-derived engines read identical rows after import (migration PR 9).
 */
import { firstRow, type D1Db, type D1PreparedStatement, type Row } from './rows';
import { validateEventParams, redactSensitive, type CreateEventParams, type DomainEvent, type EventPayload } from '../../events';
import { getTraceContext } from '../../operationTrace';

const EVENT_SCHEMA_VERSION = 1;

export function insertDomainEventD1Stmt(
  db: D1Db,
  params: CreateEventParams,
  guard?: { sql: string; params: unknown[] }
): { statement: D1PreparedStatement; event: DomainEvent } {
  validateEventParams(params);
  const timestamp = new Date();
  const eventId = `evt_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const trace = getTraceContext();
  const event: DomainEvent = {
    eventId,
    schemaVersion: EVENT_SCHEMA_VERSION,
    garageId: params.garageId,
    aggregateType: params.aggregateType,
    aggregateId: params.aggregateId,
    eventType: params.eventType,
    occurredAt: timestamp.toISOString(),
    recordedAt: timestamp.toISOString(),
    actorUid: params.actorUid || 'system',
    actorRole: params.actorRole || 'unknown',
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.correlationId || trace?.correlationId ? { correlationId: params.correlationId || trace?.correlationId } : {}),
    ...(params.operationId || trace?.operationId ? { operationId: params.operationId || trace?.operationId } : {}),
    payload: redactSensitive(params.payload) as Row
  };
  const parentPath = params.eventCollectionPath || `garages/${params.garageId}/events`;
  const values = [
    `${parentPath}/${eventId}`,
    parentPath,
    event.eventId,
    event.schemaVersion,
    event.garageId,
    event.aggregateType,
    event.aggregateId,
    event.eventType,
    event.occurredAt,
    event.recordedAt,
    event.actorUid,
    event.actorRole,
    event.idempotencyKey ?? null,
    event.correlationId ?? null,
    event.operationId ?? null,
    JSON.stringify(event.payload),
    timestamp.getTime()
  ];
  const statement = guard
    ? db.prepare(
        `INSERT INTO events (id, parentPath, eventId, schemaVersion, garageId, aggregateType, aggregateId,
           eventType, occurredAt, recordedAt, actorUid, actorRole, idempotencyKey, correlationId, operationId,
           payloadJson, createdAt)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`
      ).bind(...values, ...guard.params)
    : db.prepare(
        `INSERT INTO events (id, parentPath, eventId, schemaVersion, garageId, aggregateType, aggregateId,
           eventType, occurredAt, recordedAt, actorUid, actorRole, idempotencyKey, correlationId, operationId,
           payloadJson, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(...values);
  return { statement, event };
}

export async function insertDomainEventD1(db: D1Db, params: CreateEventParams): Promise<DomainEvent> {
  const { statement, event } = insertDomainEventD1Stmt(db, params);
  await statement.run();
  return event;
}

export interface EventsRetentionSummary {
  total: number;
  oldestOccurredAt: string | null;
  newestOccurredAt: string | null;
}

export async function eventsRetentionSummary(db: D1Db): Promise<EventsRetentionSummary> {
  const row = await firstRow(
    db,
    'SELECT COUNT(*) AS n, MIN(occurredAt) AS oldest, MAX(occurredAt) AS newest FROM events'
  );
  return {
    total: Number(row?.n ?? 0),
    oldestOccurredAt: row?.oldest != null ? String(row.oldest) : null,
    newestOccurredAt: row?.newest != null ? String(row.newest) : null
  };
}

export interface StoredEvent extends DomainEvent {
  id: string;
  createdAt: number;
}

function toStoredEvent(row: Row): StoredEvent {
  return {
    id: String(row.id),
    createdAt: Number(row.createdAt),
    eventId: String(row.eventId),
    schemaVersion: Number(row.schemaVersion),
    garageId: String(row.garageId),
    aggregateType: String(row.aggregateType) as DomainEvent['aggregateType'],
    aggregateId: String(row.aggregateId),
    eventType: String(row.eventType) as DomainEvent['eventType'],
    occurredAt: String(row.occurredAt),
    recordedAt: String(row.recordedAt),
    actorUid: String(row.actorUid),
    actorRole: String(row.actorRole),
    ...(row.idempotencyKey != null ? { idempotencyKey: String(row.idempotencyKey) } : {}),
    ...(row.correlationId != null ? { correlationId: String(row.correlationId) } : {}),
    ...(row.operationId != null ? { operationId: String(row.operationId) } : {}),
    payload: (row.payloadJson != null ? JSON.parse(String(row.payloadJson)) : {}) as EventPayload
  };
}

export interface EventsPage {
  docs: StoredEvent[];
  hasMore: boolean;
}

/** Ascending (oldest-first) export page — the archival read order. */
export async function listEventsPageAscending(
  db: D1Db,
  pageSize: number,
  cursor: { createdAt: number; id: string } | null
): Promise<EventsPage> {
  const params: unknown[] = [];
  let where = '';
  if (cursor) {
    where = 'WHERE (createdAt > ?) OR (createdAt = ? AND id > ?)';
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM events ${where} ORDER BY createdAt ASC, id ASC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  return { docs: (hasMore ? rows.slice(0, pageSize) : rows).map(toStoredEvent), hasMore };
}

export interface SubscriberDeletedIdsResult {
  ids: string[];
  truncated: boolean;
}

/**
 * Subscriber tombstones for the notebook delta sync: ids hard-deleted after
 * `sinceIso` (ISO string, lexicographic over the ISO occurredAt stamps).
 * Bounded by `limit` — a truncation flag tells the caller to fall back to a
 * full resync instead of guessing.
 */
export async function subscriberDeletedIdsSince(
  db: D1Db,
  garageId: string,
  sinceIso: string,
  limit: number
): Promise<SubscriberDeletedIdsResult> {
  const result = await db
    .prepare(
      `SELECT DISTINCT aggregateId FROM events
       WHERE garageId = ? AND aggregateType = 'subscriber' AND eventType = 'subscriber_deleted' AND occurredAt > ?
       ORDER BY aggregateId LIMIT ?`
    )
    .bind(garageId, sinceIso, limit + 1)
    .all();
  const rows = result.results || [];
  const truncated = rows.length > limit;
  const ids = (truncated ? rows.slice(0, limit) : rows)
    .map((row) => String(row.aggregateId))
    .filter((id) => id.length > 0);
  return { ids, truncated };
}
