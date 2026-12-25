/**
 * D1 read port — garage detail and list/search (Phase 3 PR 6).
 *
 * Each door returns EXACTLY the payload its Firestore route returns (or a
 * discriminated not-found the route maps to the same 404 body), so the route
 * handler only chooses the backend and wraps it in c.json.
 */
import type { D1Db, D1PreparedStatement, Row } from '../repos/rows';
import { findLegacyGarageNameKeyMatches, getGarageDoc, listGaragesPage, nameKeyBackfillStmt, searchGaragesByPrefix } from '../repos/garages';
import { getMaintainedSummaryDocs } from '../repos/maintainedSummary';
import { isUsableMaintainedSummary, readMaintainedCount } from '../../workerMaintenance';
import { safeDateMillis } from '../../workerReadHelpers';
import { normalizeArabicNameKey } from '../../garageIdentity';
import { encodePageCursor } from '../../pagination';

export type DoorResult =
  | { ok: true; payload: Row }
  | { ok: false; error: string; status: number };

/** GET /api/garages/:id — full doc passthrough; null maps to GARAGE_NOT_FOUND. */
export async function garageDetailDoor(
  db: D1Db,
  id: string
): Promise<{ garage: Row } | null> {
  const garage = await getGarageDoc(db, id);
  return garage ? { garage } : null;
}

const SEARCH_PAGE_SIZE = 50;
const SEARCH_RESULT_CAP = 50;

/** GET /api/garages search mode — prefix hits, pending excluded, newest first. */
export async function garageSearchDoor(
  db: D1Db,
  field: 'nameKey' | 'phone',
  prefix: string
): Promise<{ garages: Row[]; hasMore: boolean; nextCursor: string | null }> {
  const rows = await searchGaragesByPrefix(db, field, prefix, SEARCH_PAGE_SIZE);
  const legacyRows = field === 'nameKey'
    ? await findLegacyGarageNameKeyMatches(db, (nameKey) => nameKey.startsWith(prefix))
    : [];
  const rowsById = new Map<string, Row & { id: string }>();
  for (const row of [...rows, ...legacyRows]) rowsById.set(String(row.id), row);
  const garages = [...rowsById.values()]
    .filter((doc) => doc.status !== 'pending')
    .sort((a, b) => safeDateMillis(b.createdAt) - safeDateMillis(a.createdAt))
    .slice(0, SEARCH_RESULT_CAP);
  return { garages, hasMore: false, nextCursor: null };
}

/**
 * GET /api/garages page mode — the paged list plus the two per-garage
 * touches the Firestore path applies: the bounded nameKey backfill
 * for pre-#990 docs, and the maintained-summary carsInside override
 * (ISSUE 3 — the doc-stored counter drifts; the transactionally maintained
 * one is authoritative, floored at zero).
 */
export async function garageListPageDoor(
  db: D1Db,
  pageSize: number,
  cursorId: string | null,
  createdByDelegateId: string | null,
  scope: string
): Promise<{ garages: Row[]; hasMore: boolean; nextCursor: string | null }> {
  const page = await listGaragesPage(db, pageSize, cursorId, createdByDelegateId);
  const garages = page.docs;
  const summaries = new Map(
    (await getMaintainedSummaryDocs(db, garages.map((garage) => String(garage.id)), 'current'))
      .map((summary) => [String(summary.garageId), summary] as const)
  );
  const backfills: D1PreparedStatement[] = [];
  for (const garage of garages) {
    if (!garage.nameKey && typeof garage.name === 'string' && garage.name) {
      const healedNameKey = normalizeArabicNameKey(garage.name);
      if (healedNameKey) {
        garage.nameKey = healedNameKey;
        backfills.push(nameKeyBackfillStmt(db, String(garage.id), healedNameKey));
      }
    }
    const summary = summaries.get(String(garage.id));
    if (summary && isUsableMaintainedSummary(summary, ['carsInside'])) {
      garage.carsInside = readMaintainedCount(summary, 'carsInside');
    }
  }
  if (backfills.length > 0) await db.batch(backfills).catch(() => {});
  let nextCursor: string | null = null;
  if (page.hasMore && garages.length > 0) {
    const last = garages[garages.length - 1];
    nextCursor = encodePageCursor(scope, last.id, String(last.id));
  }
  return { garages, hasMore: page.hasMore, nextCursor };
}
