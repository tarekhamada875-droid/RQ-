/**
 * D1 read port — the delegate dashboard (financialRoutes Handler 7).
 *
 * Each door returns EXACTLY the payload its Firestore route returns, so the
 * route handler only chooses the backend and wraps it in c.json. The garage
 * page mirrors the Firestore `orderBy('createdAt','desc').orderBy('__name__',
 * 'desc')` cursor contract: cursor is (createdAtMillis, id).
 */
import type { D1Db, Row } from '../repos/rows';
import { getDelegate } from '../repos/delegates';
import { listGaragesByDelegateFieldPage } from '../repos/garages';
import { encodeFirestorePageCursor, type FirestorePageRequest } from '../../firestorePagination';
import { safeDateMillis, sanitizeDelegateDoc } from '../../workerReadHelpers';

export type DelegateDashboardSection = 'createdGarages' | 'referredGarages';

export interface DelegateGaragePage {
  garages: Row[];
  hasMore: boolean;
  nextCursor: string | null;
}

export async function readDashboardDelegate(
  db: D1Db,
  delegateId: string
): Promise<Row | null> {
  const delegate = await getDelegate(db, delegateId);
  return delegate ? sanitizeDelegateDoc(delegate) : null;
}

export async function delegateGaragePageDoor(
  db: D1Db,
  delegateId: string,
  section: DelegateDashboardSection,
  pageRequest: FirestorePageRequest
): Promise<DelegateGaragePage> {
  const field = section === 'createdGarages' ? 'createdByDelegateId' : 'referrerId';
  const rawCursor = pageRequest.cursor
    ? { createdAt: safeDateMillis(pageRequest.cursor.orderValue), id: pageRequest.cursor.documentId }
    : null;
  const page = await listGaragesByDelegateFieldPage(db, field, delegateId, pageRequest.pageSize, rawCursor);
  const garages = page.docs.map((doc) => sanitizeDelegateDoc(doc));
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    nextCursor = encodeFirestorePageCursor(pageRequest.scope, last.createdAt, last.id);
  }
  return { garages, hasMore: page.hasMore, nextCursor };
}
