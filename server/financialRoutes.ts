import type { WorkerApp } from './cloudflareWorker';
import { enforceWorkerFinancialRateLimit } from './financialRateLimit';
import { requireWorkerAuth } from './sessionInfrastructure';
import { validateIdempotencyKey } from './validation';
import { createRequestFingerprint } from './idempotencyKeys';
import { parsePageRequest } from './pagination';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { delegateGaragePageDoor, readDashboardDelegate, type DelegateDashboardSection } from './db/readPort/delegateReads';
import { settleDelegateAccountDoor } from './db/writePort/settlementWrites';
import type { ErrorLike } from './errors';
import type { WorkerContext } from './cloudflareWorker';

export function registerFinancialRoutes(app: WorkerApp): void {
// 9. Financial Transactions, Recharge Requests, Delegate Commissions & Reporting (CF7)

// Handler 7: Delegate Dashboard (GET /api/delegates/dashboard) — the duplicate
// /api/delegate/commission-earnings alias (zero callers) was removed.
// PR-D piggyback: when the client already has a fresh delegate doc snapshot from
// its session-guard onSnapshot (useGarageSession.ts:424), it can pass
// ?includeDelegate=false to skip the delegate doc read on the Worker, saving
// 1 read per poll. The response then returns `delegate: null` and the client
// uses its cached snapshot for the delegate field.
const wantsDelegateDoc = (c: WorkerContext): boolean => c.req.query('includeDelegate') !== 'false';
const handleDelegateDashboard = withErrorHandler(async (c) => {
  const user = c.get('user');
  if (user?.role !== 'delegate' || !user.entityId) {
    return c.json({ success: false, error: 'FORBIDDEN' }, 403);
  }

  const delegateId = user.entityId;
  // Firebase erasure PR 2 batch 2 (2026-12-08): the Firestore fallback branch
  // was deleted. D1 is the only backend.
  const d1 = c.env.DB;
  if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);

  const section = c.req.query('section');
  const allowedSections = ['createdGarages', 'referredGarages'];
  const readPage = async (name: DelegateDashboardSection, cursorValue?: string) => {
    const pageRequest = parsePageRequest(c.req.query('limit'), cursorValue, `delegate-dashboard:${delegateId}:${name}`);
    return delegateGaragePageDoor(d1, delegateId, name, pageRequest);
  };
  try {
    const delegate = wantsDelegateDoc(c) ? await readDashboardDelegate(d1, delegateId) : null;
    if (wantsDelegateDoc(c) && !delegate) return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 404);
    if (section && section !== 'all') {
      if (!allowedSections.includes(section)) return c.json({ success: false, error: 'INVALID_PAGE_SECTION' }, 400);
      const page = await readPage(section as DelegateDashboardSection, c.req.query('cursor'));
      return c.json({
        success: true,
        delegate,
        garages: page.garages,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
        pagination: { [section]: { hasMore: page.hasMore, nextCursor: page.nextCursor } }
      });
    }
    const [createdPage, referredPage] = await Promise.all([
      readPage('createdGarages', c.req.query('createdGaragesCursor')),
      readPage('referredGarages', c.req.query('referredGaragesCursor'))
    ]);
    const garagesById = new Map<string, any>();
    for (const doc of [...createdPage.garages, ...referredPage.garages]) {
      garagesById.set(String(doc.id), doc);
    }
    return c.json({
      success: true,
      delegate,
      garages: Array.from(garagesById.values()),
      pagination: {
        createdGarages: { hasMore: createdPage.hasMore, nextCursor: createdPage.nextCursor },
        referredGarages: { hasMore: referredPage.hasMore, nextCursor: referredPage.nextCursor }
      }
    });
  } catch (error: unknown) {
    if ((error as ErrorLike | null | undefined)?.message === 'INVALID_PAGE_SIZE' || (error as ErrorLike | null | undefined)?.message === 'INVALID_PAGE_CURSOR') {
      return c.json({ success: false, error: (error as ErrorLike).message }, 400);
    }
    throw error;
  }
}, 'Financial');

app.get('/api/delegates/dashboard', requireWorkerAuth, handleDelegateDashboard);

// Handler 8: Settle Delegate Commission / Withdrawal (POST /api/delegate/withdraw-commission & POST /api/delegates/settle-account)
const handleSettleDelegateAccount = withAdmin(async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const id = body.id || body.delegateId;
    if (!id) return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);

    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    if (!idempotencyKey) return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' }, 400);
    const requestFingerprint = createRequestFingerprint({ id });

    // Firebase erasure PR 2 batch 2 (2026-12-08): the Firestore fallback branch
    // was deleted. D1 is the only backend.
    const d1 = c.env.DB;
    if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);

    const outcome = await settleDelegateAccountDoor(d1, {
      delegateId: id,
      actorUid: user?.uid ?? null,
      idempotencyKey,
      requestFingerprint
    });
    if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
    if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
    if (outcome.status === 'not-found') return c.json({ success: false, error: 'DELEGATE_NOT_FOUND' }, 500);
    if (outcome.status === 'no-unsettled-commission') return c.json({ success: false, error: 'NO_UNSETTLED_COMMISSION' }, 409);
    if (outcome.status === 'busy') return c.json({ success: false, error: 'SETTLEMENT_BUSY' }, 503);
    return c.json(outcome.resultData);
  } catch (err: unknown) {
    console.error('[Worker Delegate] Error settling account:', err);
    if ((err as ErrorLike | null | undefined)?.message === 'NO_UNSETTLED_COMMISSION') {
      return c.json({ success: false, error: 'NO_UNSETTLED_COMMISSION' }, 409);
    }
    return c.json({ success: false, error: (err as ErrorLike | null | undefined)?.message || 'SERVER_ERROR' }, 500);
  }
});

app.post('/api/delegate/withdraw-commission', requireWorkerAuth, enforceWorkerFinancialRateLimit, handleSettleDelegateAccount);
app.post('/api/delegates/settle-account', requireWorkerAuth, enforceWorkerFinancialRateLimit, handleSettleDelegateAccount);

// Handler 9 (GET /api/financial-summary & GET /api/reports/financial) was deleted
// as dead code — no client caller. See PR-B2.

}
