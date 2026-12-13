/**
 * D1 read port — admin doors (Phase 3 PR 6).
 *
 * Each function returns EXACTLY the payload object its Firestore route
 * returns, so the route handler only chooses the backend and wraps it in
 * c.json. Shapes are produced by the repos + rowToDoc (Date objects for
 * timestamps, booleans, JSON columns spread back into the doc).
 */
import type { D1Db } from '../repos/rows';
import { listDelegatesPage } from '../repos/delegates';
import { getAdminSummary, sumGarageTotalAdminRevenue, updateAdminSummary } from '../repos/adminSummary';
import { listPaidGrantsPage, resolveGarageNames } from '../repos/creditLedger';
import { eventsRetentionSummary, listEventsPageAscending, type EventsRetentionSummary } from '../repos/events';
import { sanitizeDelegateDoc } from '../../workerReadHelpers';
import { addMoneyRounded } from '../../money';
import { encodeFirestorePageCursor } from '../../firestorePagination';

export interface DelegatesListPayload {
  delegates: Array<Record<string, unknown>>;
  hasMore: boolean;
  nextCursor: string | null;
}

export async function listDelegatesDoor(
  db: D1Db,
  pageSize: number,
  cursor: { createdAt: number; id: string } | null
): Promise<DelegatesListPayload> {
  const page = await listDelegatesPage(db, pageSize, cursor);
  const delegates = page.docs.map((doc) => sanitizeDelegateDoc(doc));
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    const lastCreatedAt = typeof last.createdAt === 'number'
      ? last.createdAt
      : last.createdAt instanceof Date
        ? last.createdAt.getTime()
        : 0;
    nextCursor = btoa(`${lastCreatedAt},${last.id}`);
  }
  return { delegates, hasMore: page.hasMore, nextCursor };
}

export type IncomeSummaryPayload =
  | { totalIncomeEgp: number; recounted: boolean }
  | { totalIncomeEgp: number; recounted: true };

export async function incomeSummaryDoor(db: D1Db): Promise<IncomeSummaryPayload> {
  const summary = await getAdminSummary(db, 'global');
  const summaryRevenue = Number((summary?.totalAdminRevenue as number | undefined) ?? 0);

  if (!summary || !summary.incomeRecountAt) {
    // One-time alignment (see incomeRoutes.ts header): Σ the authoritative
    // per-garage counter, never lower the stored total, stamp the recount.
    const sum = await sumGarageTotalAdminRevenue(db);
    const missing = Math.max(0, Math.round((sum - summaryRevenue) * 100) / 100);
    const alignedTotal = addMoneyRounded(summaryRevenue, missing);
    await updateAdminSummary(db, 'global', {
      totalAdminRevenue: alignedTotal,
      extra: { incomeRecountAt: new Date().toISOString() }
    });
    return { totalIncomeEgp: alignedTotal, recounted: true };
  }

  return { totalIncomeEgp: summaryRevenue, recounted: false };
}

export interface IncomeHistoryPayload {
  rows: Array<Record<string, unknown>>;
  hasMore: boolean;
  nextCursor: string | null;
}

export async function incomeHistoryDoor(
  db: D1Db,
  pageSize: number,
  cursor: { occurredAt: string; id: string } | null,
  scope: string
): Promise<IncomeHistoryPayload> {
  const page = await listPaidGrantsPage(db, pageSize, cursor);
  // Field-for-field the same mapping the Firestore route applies to
  // `doc.data()` — passthrough, no invented nulls (absent Firestore fields
  // drop their JSON keys; sparse D1 rows read back NULL and are kept as-is).
  const rows = page.docs.map((row) => ({
    id: row.id,
    garageId: row.garageId,
    garageName: typeof row.garageName === 'string' ? row.garageName : '',
    amount: row.amount,
    paymentAmountEgp: row.paymentAmountEgp,
    balanceAfter: row.balanceAfter,
    occurredAt: row.occurredAt,
    reason: row.reason,
    source: row.source
  }));

  // Legacy rows predate garageName stamping — resolve the missing names with
  // one lookup per distinct id (fades out as history ages).
  const missingNameIds = [...new Set(rows
    .filter((row) => !row.garageName && row.garageId)
    .map((row) => String(row.garageId)))];
  if (missingNameIds.length) {
    const nameById = await resolveGarageNames(db, missingNameIds);
    for (const row of rows) {
      if (!row.garageName && nameById.has(String(row.garageId))) {
        row.garageName = nameById.get(String(row.garageId)) || '';
      }
    }
  }

  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    // Same opaque cursor contract as the Firestore route's buildFirestorePage:
    // clients (and cutover-era bookmarks) must not be able to tell backends apart.
    nextCursor = encodeFirestorePageCursor(scope, last.occurredAt, last.id);
  }
  return { rows, hasMore: page.hasMore, nextCursor };
}

export type EventsRetentionPayload = EventsRetentionSummary;

export async function eventsRetentionDoor(db: D1Db): Promise<EventsRetentionPayload> {
  return eventsRetentionSummary(db);
}

export interface EventsExportPayload {
  rows: Array<Record<string, unknown>>;
  hasMore: boolean;
  nextCursor: string | null;
}

/** GET /api/admin/events/export — oldest-first archival pages of the money-note ledger. */
export async function eventsExportDoor(
  db: D1Db,
  pageSize: number,
  cursor: { createdAt: number; id: string } | null,
  scope: string
): Promise<EventsExportPayload> {
  const page = await listEventsPageAscending(db, pageSize, cursor);
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    nextCursor = encodeFirestorePageCursor(scope, last.createdAt, last.id);
  }
  return { rows: page.docs as unknown as Array<Record<string, unknown>>, hasMore: page.hasMore, nextCursor };
}
