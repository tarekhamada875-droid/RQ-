/**
 * D1 read port — the garage subscriber BFF doors (Phase 3 PR 6):
 * paginated subscribers, by-plate lookup, and the notebook delta feed.
 */
import type { D1Db, Row } from '../repos/rows';
import {
  countSubscribers,
  getSubscriberDocByPlateRaw,
  listSubscriberEventsPage,
  listSubscribersChangedPage,
  listSubscribersPage
} from '../repos/subscribers';
import { latestSubscriberEventRowId, subscriberEventCursorBelongsToGarage } from '../repos/events';
import { encodePageCursor } from '../../pagination';

export interface SubscribersPayload {
  garageId: string;
  subscribers: Row[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** GET /api/garages/:id/subscribers — createdAt desc with an id tiebreaker. */
export async function subscribersPageDoor(
  db: D1Db,
  garageId: string,
  pageSize: number,
  cursor: { createdAt: number; id: string } | null,
  scope: string
): Promise<SubscribersPayload> {
  const page = await listSubscribersPage(db, garageId, pageSize, cursor);
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    nextCursor = encodePageCursor(scope, last.createdAt, last.id);
  }
  return { garageId, subscribers: page.docs, nextCursor, hasMore: page.hasMore };
}

/** GET /api/garages/:id/subscribers/by-plate — 200 with subscriber:null when absent. */
export async function subscriberByPlateDoor(
  db: D1Db,
  garageId: string,
  plateRaw: string
): Promise<{ garageId: string; subscriber: Row | null }> {
  const subscriber = await getSubscriberDocByPlateRaw(db, garageId, plateRaw);
  return { garageId, subscriber };
}

export interface SubscribersDeltaPayload {
  garageId: string;
  changed: Row[];
  deletedIds: string[];
  deletionsTruncated: boolean;
  activeCount: number;
  serverTime: number;
  syncCursor: number;
  fullSyncRequired: boolean;
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * GET /api/garages/:id/subscribers/delta — the notebook's synchronization feed.
 * A supplied sync cursor reads subscriber events in database row order. Legacy
 * numeric watermarks require a full resync so older timestamps cannot hide a
 * write that committed during an earlier read.
 */
async function subscribersEventDeltaDoor(
  db: D1Db,
  garageId: string,
  syncCursor: number,
  pageSize: number,
  cursor: { changedAt: number; id: string } | null,
  scope: string
): Promise<SubscribersDeltaPayload> {
  const afterRowId = cursor?.changedAt ?? syncCursor;
  if (!Number.isSafeInteger(afterRowId) || afterRowId < syncCursor) {
    throw new Error('INVALID_PAGE_CURSOR');
  }
  const page = await listSubscriberEventsPage(db, garageId, afterRowId, pageSize);
  const changed = page.docs.flatMap((event) =>
    event.eventType === 'subscriber_deleted' || !event.subscriber ? [] : [event.subscriber]
  );
  const deletedIds = page.docs
    .filter((event) => event.eventType === 'subscriber_deleted')
    .map((event) => event.aggregateId)
    .filter((id) => id.length > 0);
  const last = page.docs[page.docs.length - 1];
  const nextCursor = page.hasMore && last
    ? encodePageCursor(scope, last.eventRowId, last.eventId)
    : null;
  const activeCount = await countSubscribers(db, garageId);
  return {
    garageId,
    changed,
    deletedIds,
    deletionsTruncated: false,
    activeCount,
    serverTime: Date.now(),
    syncCursor: page.lastEventRowId ?? afterRowId,
    fullSyncRequired: false,
    nextCursor,
    hasMore: page.hasMore
  };
}

export async function subscribersDeltaDoor(
  db: D1Db,
  garageId: string,
  sinceMs: number,
  pageSize: number,
  cursor: { changedAt: number; id: string } | null,
  scope: string,
  syncCursor?: number | null
): Promise<SubscribersDeltaPayload> {
  if (syncCursor !== undefined && syncCursor !== null) {
    const latestCursor = await latestSubscriberEventRowId(db, garageId);
    const afterRowId = cursor?.changedAt ?? syncCursor;
    const validCursorNumbers = Number.isSafeInteger(syncCursor) && syncCursor >= 0
      && Number.isSafeInteger(afterRowId) && afterRowId >= syncCursor;
    const cursorBelongs = validCursorNumbers
      ? await subscriberEventCursorBelongsToGarage(db, garageId, syncCursor)
      : false;
    const pageCursorBelongs = !validCursorNumbers
      ? false
      : afterRowId === syncCursor
        ? cursorBelongs
        : await subscriberEventCursorBelongsToGarage(db, garageId, afterRowId);
    if (
      !validCursorNumbers || !cursorBelongs || !pageCursorBelongs ||
      syncCursor > latestCursor || afterRowId > latestCursor
    ) {
      syncCursor = null;
      sinceMs = 1;
    }
  }
  if (syncCursor !== undefined && syncCursor !== null) {
    return subscribersEventDeltaDoor(db, garageId, syncCursor, pageSize, cursor, scope);
  }

  const fullSyncRequired = sinceMs > 0;
  const eventCursor = await latestSubscriberEventRowId(db, garageId);
  const page = await listSubscribersChangedPage(
    db,
    garageId,
    fullSyncRequired ? 0 : sinceMs,
    pageSize,
    fullSyncRequired ? null : cursor
  );
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    const lastChangedAt = Number(last.updatedAt ?? last.createdAt ?? 0);
    nextCursor = encodePageCursor(scope, lastChangedAt, String(last.id));
  }

  const activeCount = await countSubscribers(db, garageId);
  return {
    garageId,
    changed: page.docs,
    deletedIds: [],
    deletionsTruncated: fullSyncRequired,
    activeCount,
    serverTime: Date.now(),
    syncCursor: eventCursor,
    fullSyncRequired,
    nextCursor,
    hasMore: page.hasMore
  };
}


