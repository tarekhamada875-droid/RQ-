/**
 * GET /api/garages — paginated garage list (admin sees all, delegate sees
 * own-created garages).
 *
 * Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { parsePageRequest } from '../pagination';
import { normalizeArabicNameKey } from '../garageIdentity';
import { normalizeDigits } from '../pinCrypto';
import { garageListPageDoor, garageSearchDoor } from '../db/readPort/garageReads';
import type { ErrorLike } from '../errors';

const SEARCH_MIN_CHARS = 2;

export function registerGarageList(app: WorkerApp): void {
app.get('/api/garages', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user');
  if (!['admin', 'delegate'].includes(user?.role || '')) {
    return c.json({ success: false, error: 'FORBIDDEN' }, 403);
  }

  // Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
  // branches were deleted. D1 is the only backend.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const d1 = c.env.DB;

  // ── Search mode (admin only) ──────────────────────────────────────────
  const rawSearch = (c.req.query('q') || '').trim();
  if (rawSearch.length >= SEARCH_MIN_CHARS && user?.role === 'admin') {
    const digitsOnly = /^[0-9\s+]+$/.test(normalizeDigits(rawSearch));
    const searchField = digitsOnly ? 'phone' : 'nameKey';
    const searchPrefix = digitsOnly
      ? normalizeDigits(rawSearch).replace(/[^0-9]/g, '')
      : normalizeArabicNameKey(rawSearch);
    if (searchPrefix) {
      const payload = await garageSearchDoor(d1, searchField, searchPrefix);
      return c.json({ success: true, ...payload });
    }
  }

  let pageScope = `garages:admin:${user!.uid}`;
  if (user?.role === 'delegate') {
    const delegateId = user.entityId || user.uid;
    pageScope = `garages:delegate:${delegateId}`;
  }

  let pageRequest;
  try {
    pageRequest = parsePageRequest(c.req.query('limit'), c.req.query('cursor'), pageScope);
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as ErrorLike | null | undefined)?.message === 'INVALID_PAGE_SIZE' ? 'INVALID_PAGE_SIZE' : 'INVALID_PAGE_CURSOR' }, 400);
  }

  const delegateId = user?.role === 'delegate' ? (user.entityId || user.uid) : null;
  const payload = await garageListPageDoor(
    d1,
    pageRequest.pageSize,
    pageRequest.cursor?.documentId ?? null,
    delegateId,
    pageScope
  );
  return c.json({ success: true, ...payload });
}, 'Garage'));
}
