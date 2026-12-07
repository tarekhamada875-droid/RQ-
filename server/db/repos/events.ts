/**
 * Events repo — D1 access for the events table (Phase 3 PR 7).
 *
 * The money-note event ledger (owner decision D5): subscriber lifecycle,
 * delegate settlements, commissions, credit grants/requests. The D1 insert
 * mirrors server/events.ts recordDomainEventInTransaction byte-for-byte on
 * the envelope — same eventId shape, same validation, same redaction — so
 * event-derived engines read identical rows after import (migration PR 9).
 */
import { runStmt, type D1Db, type Row } from './rows';
import { validateEventParams, redactSensitive, type CreateEventParams, type DomainEvent } from '../../events';
import { getTraceContext } from '../../operationTrace';

const EVENT_SCHEMA_VERSION = 1;

export async function insertDomainEventD1(db: D1Db, params: CreateEventParams): Promise<DomainEvent> {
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
  await runStmt(
    db,
    `INSERT INTO events (id, parentPath, eventId, schemaVersion, garageId, aggregateType, aggregateId,
       eventType, occurredAt, recordedAt, actorUid, actorRole, idempotencyKey, correlationId, operationId,
       payloadJson, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  );
  return event;
}
