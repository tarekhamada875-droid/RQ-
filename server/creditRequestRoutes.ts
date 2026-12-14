import type { WorkerApp, WorkerUser } from './cloudflareWorker';
import {
  listDelegateCreditRequestsD1, queryAdminCreditRequestsD1, createCreditRequestDoor,
  approveCreditRequestDoor, rejectCreditRequestDoor,
} from './db/writePort/creditRequestWrites';
import { getGarageDoc } from './db/repos/garages';
import { requireWorkerAuth } from './sessionInfrastructure';
import { validateId, validateNumber } from './validation';
import { CREDIT_AMOUNT_MAX_EGP, CREDIT_AMOUNT_MIN_EGP } from './domain/limits';
import { withAdmin, withErrorHandler } from './routes/combinators';


/**
 * Credit-request routes for the delegate → admin credit request flow.
 *
 * Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
 * branches and the standalone queryAdminCreditRequests helper were
 * deleted. D1 is the only backend.
 */
export function registerCreditRequestRoutes(app: WorkerApp): void {

  // ── Delegate creates a credit request ────────────────────────────────
  app.post('/api/delegates/credit-requests', requireWorkerAuth, withErrorHandler(async (c: any) => {
    const user = c.get('user') as WorkerUser;
    if (user?.role !== 'delegate') {
      return c.json({ success: false, error: 'FORBIDDEN: Delegate role required' }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const { garageId, amount: rawAmount } = body || {};
    if (!garageId) {
      return c.json({ success: false, error: 'GARAGE_ID_REQUIRED' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    const amount = validateNumber(rawAmount, 'amount', { min: CREDIT_AMOUNT_MIN_EGP, max: CREDIT_AMOUNT_MAX_EGP, integerOnly: true });

    const delegateId = user.entityId || user.uid;

    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const garageDoc = await getGarageDoc(c.env.DB, validatedGarageId);
    if (!garageDoc) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
    if (garageDoc.createdByDelegateId !== delegateId) {
      return c.json({ success: false, error: 'FORBIDDEN: You can only request credits for garages you created' }, 403);
    }
    if (garageDoc.billingModel !== 'prepaid_credits') {
      return c.json({ success: false, error: 'GARAGE_NOT_PREPAID' }, 400);
    }
    const outcome = await createCreditRequestDoor(c.env.DB, {
      garageId: validatedGarageId,
      amount,
      delegateId,
      delegateName: user.displayName || '',
      garageName: garageDoc.name ? String(garageDoc.name) : ''
    });
    if (outcome.status === 'pending-exists') return c.json({ success: false, error: 'PENDING_REQUEST_EXISTS' }, 409);
    return c.json({ success: true, id: outcome.id });
  }, 'CreditRequest'));

  // ── Delegate lists their own credit requests ─────────────────────────
  app.get('/api/delegates/credit-requests', requireWorkerAuth, withErrorHandler(async (c: any) => {
    const user = c.get('user') as WorkerUser;
    if (user?.role !== 'delegate') {
      return c.json({ success: false, error: 'FORBIDDEN: Delegate role required' }, 403);
    }
    const delegateId = user.entityId || user.uid;
    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const requests = await listDelegateCreditRequestsD1(c.env.DB, delegateId);
    return c.json({ success: true, requests });
  }, 'CreditRequest'));

  // ── Admin lists credit requests by status ────────────────────────────
  app.get('/api/admin/credit-requests', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    const status = c.req.query('status') || 'pending';
    if (!['pending', 'approved', 'rejected'].includes(status)) {
      return c.json({ success: false, error: 'INVALID_STATUS' }, 400);
    }

    const limitParam = parseInt(c.req.query('limit') || '50', 10);
    const pageSize = Number.isSafeInteger(limitParam) && limitParam > 0 && limitParam <= 100 ? limitParam : 50;

    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const d1 = await queryAdminCreditRequestsD1(c.env.DB, status as 'pending' | 'approved' | 'rejected', pageSize);
    return c.json({ success: true, requests: d1.requests, hasMore: d1.hasMore });
  }), 'CreditRequest'));

  // ── Admin approves a credit request ──────────────────────────────────
  app.post('/api/admin/credit-requests/:id/approve', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    const user = c.get('user') as WorkerUser;
    const requestId = validateId(c.req.param('id'), 'id', true);
    const callerUid = user.uid;

    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const granted = await approveCreditRequestDoor(c.env.DB, {
      requestId,
      callerUid,
      callerDisplayName: user.displayName || ''
    });
    return c.json({ success: true, ...granted });
  }), 'CreditRequest'));

  // ── Admin rejects a credit request ───────────────────────────────────
  app.post('/api/admin/credit-requests/:id/reject', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    const user = c.get('user') as WorkerUser;
    const requestId = validateId(c.req.param('id'), 'id', true);
    const callerUid = user.uid;

    // Optional short reason shown to the delegate on his rejected badge.
    const body = await c.req.json().catch(() => ({}));
    const rejectionReason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) : '';

    // Firebase erasure PR 2 batch 8 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const preCheck = await c.env.DB.prepare('SELECT status FROM credit_requests WHERE id = ?').bind(requestId).first();
    if (!preCheck) return c.json({ success: false, error: 'CREDIT_REQUEST_NOT_FOUND' }, 404);
    if (preCheck.status !== 'pending') return c.json({ success: false, error: 'CREDIT_REQUEST_ALREADY_PROCESSED' }, 409);
    await rejectCreditRequestDoor(c.env.DB, { requestId, callerUid, rejectionReason });
    return c.json({ success: true });
  }), 'CreditRequest'));
}
