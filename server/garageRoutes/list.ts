/**
 * GET /api/garages — paginated garage list (admin sees all, delegate sees
 * own-created garages).
 *
 * Body moved verbatim from server/garageRoutes.ts (audit Phase 3 file
 * split, 2026-11-19) — no logic changes.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { buildFirestorePage, firestorePageStartAfter, parseFirestorePageRequest } from '../firestorePagination';
import { isUsableMaintainedSummary, maintainedGarageSummaryRef, readMaintainedCount } from '../workerMaintenance';
import { normalizeArabicNameKey } from '../garageIdentity';
import { normalizeDigits } from '../pinCrypto';
import { resolveDataBackend } from '../dataBackend';
import { garageListPageDoor, garageSearchDoor } from '../db/readPort/garageReads';

// Phase 3 (owner connected-audit plan): server-side admin search. The
// client previously filtered only the pages it had loaded, so a garage on
// an unloaded page was invisible to search. `?q=` switches this route into
// search mode for admins: two single-field prefix range queries (nameKey +
// phone) run in parallel, merge, and return up to SEARCH_RESULT_CAP rows.
// Both are single-field range queries — covered by Firestore's automatic
// single-field indexes, so NO new composite index is required.
const SEARCH_MIN_CHARS = 2;
const SEARCH_RESULT_CAP = 50;
const SEARCH_PAGE_SIZE = 50;

function prefixRangeQuery(collection: any, field: string, prefix: string) {
  return collection
    .where(field, '>=', prefix)
    .where(field, '<=', `${prefix}\uf8ff`)
    .limit(SEARCH_PAGE_SIZE);
}

function createdAtMillis(data: any): number {
  const value = data?.createdAt;
  if (value == null) return 0;
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof value?.toMillis === 'function') return value.toMillis();
  return 0;
}

export function registerGarageList(app: WorkerApp): void {
app.get('/api/garages', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  if (!['admin', 'delegate'].includes(user?.role || '')) {
    return c.json({ success: false, error: 'FORBIDDEN' }, 403);
  }

  const garagesCollection = adminDb.collection('garages');

  // ── Search mode (admin only) ──────────────────────────────────────────
  // Delegates deliberately ignore `q`: the search UI is an admin surface,
  // and a delegate-scoped search would need a (createdByDelegateId, nameKey)
  // composite index for zero current UI benefit. If both normalized
  // prefixes collapse to empty (punctuation-only query), fall through to
  // the normal paginated page.
  const rawSearch = (c.req.query('q') || '').trim();
  if (rawSearch.length >= SEARCH_MIN_CHARS && user?.role === 'admin') {
    const digitsOnly = /^[0-9\s+]+$/.test(normalizeDigits(rawSearch));
    // Digits-only → phone prefix; anything else → nameKey prefix. One range
    // query per search keeps the read cost flat and avoids a pointless query
    // against the other field (a digits-only string can never prefix-match a
    // normalized Arabic name and vice versa).
    const searchField = digitsOnly ? 'phone' : 'nameKey';
    const searchPrefix = digitsOnly
      ? normalizeDigits(rawSearch).replace(/[^0-9]/g, '')
      : normalizeArabicNameKey(rawSearch);
    if (searchPrefix) {
      if (resolveDataBackend(c.env) === 'd1') {
        if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
        const payload = await garageSearchDoor(c.env.DB, searchField, searchPrefix);
        return c.json({ success: true, ...payload });
      }
      const snap = await prefixRangeQuery(garagesCollection, searchField, searchPrefix).get();
      const byId = new Map<string, any>();
      for (const docSnap of snap.docs) {
        const data = docSnap.data() || {};
        // Pending garages are never searchable (client mirrors this).
        if (data.status === 'pending') continue;
        byId.set(docSnap.id, { id: docSnap.id, ...data });
      }
      const searchResults = [...byId.values()]
        .sort((a: any, b: any) => createdAtMillis(b) - createdAtMillis(a))
        .slice(0, SEARCH_RESULT_CAP);
      // No maintained-summary override here: the search tile shows name /
      // badges only, and skipping saves up to 50 reads per search.
      return c.json({ success: true, garages: searchResults, hasMore: false, nextCursor: null });
    }
  }
  let query: any = garagesCollection;
  let pageScope = `garages:admin:${user.uid}`;
  if (user?.role === 'delegate') {
    const delegateId = user.entityId || user.uid;
    query = query.where('createdByDelegateId', '==', delegateId);
    pageScope = `garages:delegate:${delegateId}`;
  }

  let pageRequest;
  try {
    pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), pageScope);
  } catch (error: any) {
    return c.json({ success: false, error: error?.message === 'INVALID_PAGE_SIZE' ? 'INVALID_PAGE_SIZE' : 'INVALID_PAGE_CURSOR' }, 400);
  }

  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const delegateId = user?.role === 'delegate' ? (user.entityId || user.uid) : null;
    const payload = await garageListPageDoor(
      c.env.DB,
      pageRequest.pageSize,
      pageRequest.cursor?.documentId ?? null,
      delegateId,
      pageScope
    );
    return c.json({ success: true, ...payload });
  }

  query = query.orderBy('__name__', 'desc');
  query = firestorePageStartAfter(query, garagesCollection, pageRequest.cursor, '__name__');
  const snap = await query.limit(pageRequest.pageSize + 1).get();
  const garagePage = buildFirestorePage(snap.docs, pageRequest, '__name__');
  const garages = garagePage.documents.map((docSnap: any) => ({ id: docSnap.id, ...(docSnap.data() || {}) }));

  // ISSUE 3 (owner debug audit, finding 3, 2026-11-19): the admin/delegate
  // garage list endpoint was returning the raw `carsInside` field from each
  // garage doc. That field is maintained by check-in/check-out handlers via
  // read-modify-write (NOT a transactional increment), so it drifts whenever
  // a transaction is interrupted (tab closed, network failed, SW stale).
  // The owner's debug file showed carsInside=0 on the admin list view for a
  // garage that actually had 67 vehicles inside — verified by the same
  // garage's verify-pin response which correctly read from the maintained
  // summary doc.
  //
  // Fix: batch-read the maintained_summary/current doc for every garage on
  // the page (one Firestore read per garage — counts as N reads against the
  // daily quota but is far cheaper than re-running the dashboard-summary
  // rebuild on each list call). When a maintained summary is fresh and
  // schema-current, override the doc-stored carsInside with the maintained
  // value. When the maintained summary is missing/stale (e.g. a brand-new
  // garage that has never had a check-in or a dashboard-summary rebuild),
  // fall back to the doc-stored value so we don't lose data.
  if (garages.length > 0) {
    const summaryRefs = garages.map((g: any) => maintainedGarageSummaryRef(g.id));
    const summarySnaps = await Promise.all(summaryRefs.map((ref: any) => ref.get()));
    for (let i = 0; i < garages.length; i += 1) {
      const summarySnap = summarySnaps[i];
      const summary = summarySnap.exists ? summarySnap.data() || {} : null;
      // Self-heal (server-side search, Phase 3): garage docs written before
      // nameKey existed (pre-#990) would be invisible to name-prefix search
      // forever. Backfill opportunistically — one merge write per legacy
      // doc, exactly once, via waitUntil so the response never blocks.
      if (!garages[i].nameKey && typeof garages[i].name === 'string' && garages[i].name) {
        const healedNameKey = normalizeArabicNameKey(garages[i].name);
        if (healedNameKey) {
          garages[i].nameKey = healedNameKey;
          try {
            c.executionCtx.waitUntil(
              adminDb.collection('garages').doc(garages[i].id).set({ nameKey: healedNameKey }, { merge: true }).catch(() => {}),
            );
          } catch {
            // executionCtx unavailable in some test harnesses — the next
            // page load retries the backfill; never fail the list.
          }
        }
      }
      if (summary && isUsableMaintainedSummary(summary, ['carsInside'])) {
        // Override the doc-stored value with the authoritative maintained count.
        // The maintained summary is updated transactionally via FieldValue.increment
        // on every check-in/check-out, so it's always accurate even when the
        // doc-stored carsInside has drifted.
        // PR D: floored at zero — the maintained copy is incremented
        // atomically, so a drifted doc can hold a negative value that must
        // never reach the admin list.
        garages[i].carsInside = readMaintainedCount(summary, 'carsInside');
      }
    }
  }

  // Perf audit F1: the list used to be sent twice (`garages` + `items`), doubling
  // the payload of the heaviest admin endpoint. Frontend only reads `garages`.
  return c.json({ success: true, garages, hasMore: garagePage.hasMore, nextCursor: garagePage.nextCursor });
}, 'Garage'));
}
