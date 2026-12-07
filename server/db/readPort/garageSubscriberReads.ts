/**
 * D1 read port — the garage subscriber BFF doors (Phase 3 PR 6):
 * paginated subscribers, by-plate lookup, credit-grant-logs/latest.
 */
import type { D1Db, Row } from '../repos/rows';
import { getSubscriberDocByPlateRaw, listSubscribersPage } from '../repos/subscribers';
import { latestActivityLogByActionType } from '../repos/activityLogs';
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

/** GET /api/garages/:id/credit-grant-logs/latest — newest credit_grant log. */
export async function creditGrantLogsLatestDoor(
  db: D1Db,
  garageId: string
): Promise<{ garageId: string; log: Row | null }> {
  const log = await latestActivityLogByActionType(db, garageId, 'credit_grant');
  return { garageId, log };
}
