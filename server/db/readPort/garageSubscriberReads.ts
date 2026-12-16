/**
 * D1 read port — the garage subscriber BFF doors (Phase 3 PR 6):
 * paginated subscribers, by-plate lookup, and the notebook delta feed.
 */
import type { D1Db, Row } from '../repos/rows';
import {
  countSubscribers,
  getSubscriberDocByPlateRaw,
  listSubscribersChangedPage,
  listSubscribersPage
} from '../repos/subscribers';
import { subscriberDeletedIdsSince } from '../repos/events';
import { encodeFirestorePageCursor } from '../../firestorePagination';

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
    nextCursor = encodeFirestorePageCursor(scope, last.createdAt, last.id);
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
  nextCursor: string | null;
  hasMore: boolean;
}

const DELETIONS_PAGE_LIMIT = 500;

/**
 * GET /api/garages/:id/subscribers/delta — the notebook's watermark feed.
 * `sinceMs` is the server clock the phone last synced at; `sinceMs = 0` is
 * the full first sync (every row arrives as "changed", deletions are empty
 * because the phone replaces its store wholesale). Deletions come from the
 * subscriber_deleted event ledger — no tombstone table. Phone-side upserts
 * are keyed by id, so an overlapping watermark is always safe.
 */
export async function subscribersDeltaDoor(
  db: D1Db,
  garageId: string,
  sinceMs: number,
  pageSize: number,
  cursor: { changedAt: number; id: string } | null,
  scope: string
): Promise<SubscribersDeltaPayload> {
  const page = await listSubscribersChangedPage(db, garageId, sinceMs, pageSize, cursor);
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    const lastChangedAt = Number(last.updatedAt ?? last.createdAt ?? 0);
    nextCursor = encodeFirestorePageCursor(scope, lastChangedAt, String(last.id));
  }

  let deletedIds: string[] = [];
  let deletionsTruncated = false;
  if (sinceMs > 0 && !cursor) {
    const deletions = await subscriberDeletedIdsSince(
      db, garageId, new Date(sinceMs).toISOString(), DELETIONS_PAGE_LIMIT
    );
    deletedIds = deletions.ids;
    deletionsTruncated = deletions.truncated;
  }

  const activeCount = await countSubscribers(db, garageId);
  return {
    garageId,
    changed: page.docs,
    deletedIds,
    deletionsTruncated,
    activeCount,
    serverTime: Date.now(),
    nextCursor,
    hasMore: page.hasMore
  };
}


