/**
 * Credit read routes — per-garage credit price (POST credit-rate) and the
 * scoped, paginated credit history (GET credit-ledger).
 *
 * Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import type { WorkerApp } from '../cloudflareWorker';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateId, validateNumber, sanitizePayload } from '../validation';
import { roundCreditRateForStorage } from '../domain/creditRateStorage';
import { CREDIT_PRICE_MAX, CREDIT_PRICE_MIN } from '../domain/limits';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { withAdmin } from '../routes/combinators';
import { parseFirestorePageRequest } from '../firestorePagination';
import { creditLedgerDoor } from '../db/readPort/creditLedgerReads';
import { getGarageDoc } from '../db/repos/garages';
import { runStmt } from '../db/repos/rows';

export function registerCreditReadRoutes(app: WorkerApp): void {
  app.post('/api/garages/:id/credit-rate', requireWorkerAuth, withAdmin(async (c) => {
    try {
      const garageId = validateId(c.req.param('id'), 'garageId', true);
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const sanitized = sanitizePayload(body, ['egpPerCredit', 'clear'], false);
      // Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
      // branch was deleted. D1 is the only backend.
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const garageRow = await getGarageDoc(c.env.DB, garageId);
      if (!garageRow) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
      if (garageRow.billingModel !== 'prepaid_credits') {
        return c.json({ success: false, error: 'GARAGE_NOT_PREPAID' }, 400);
      }
      if (sanitized.clear === true) {
        await runStmt(c.env.DB, 'UPDATE garages SET creditRateOverride = NULL, updatedAt = ? WHERE id = ?', Date.now(), garageId);
        return c.json({ success: true, cleared: true });
      }
      const egpPerCredit = validateNumber(sanitized.egpPerCredit, 'egpPerCredit', { min: CREDIT_PRICE_MIN, max: CREDIT_PRICE_MAX });
      const creditRate = roundCreditRateForStorage(1 / egpPerCredit);
      if (!Number.isFinite(creditRate) || creditRate <= 0) {
        return c.json({ success: false, error: 'INVALID_CREDIT_RATE' }, 400);
      }
      await runStmt(c.env.DB, 'UPDATE garages SET creditRateOverride = ?, updatedAt = ? WHERE id = ?', creditRate, Date.now(), garageId);
      return c.json({ success: true, cleared: false, creditRate, egpPerCredit });
    } catch (error: any) {
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  }, { error: 'ADMIN_ONLY' }));

  const CREDIT_LEDGER_KINDS: ReadonlySet<string> = new Set([
    'paid_grant', 'referral_award', 'trial_grant', 'regular_entry_debit',
    'subscriber_renewal_debit', 'correction_delta',
  ]);

  app.get('/api/garages/:id/credit-ledger', requireWorkerAuth, async (c) => {
    try {
      const user = c.get('user');
      const garageId = validateId(c.req.param('id'), 'garageId', true);
      const scopedGarage = user?.role === 'garage' && (user?.garageId === garageId || user?.entityId === garageId);
      if (user?.role !== 'admin' && !scopedGarage) return c.json({ success: false, error: 'FORBIDDEN' }, 403);
      const kindFilter = (c.req.query('kind') || '').trim();
      if (kindFilter && !CREDIT_LEDGER_KINDS.has(kindFilter)) {
        return c.json({ success: false, error: 'INVALID_LEDGER_KIND' }, 400);
      }
      const pageRequest = parseFirestorePageRequest(c.req.query('limit'), c.req.query('cursor'), `credit-ledger:${garageId}`);

      // Firebase erasure PR 2 batch 7 (2026-12-08): the Firestore fallback
      // branch was deleted. D1 is the only backend.
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const cursor = pageRequest.cursor
        ? {
            occurredAt: pageRequest.cursor.orderValue instanceof Date
              ? pageRequest.cursor.orderValue.toISOString()
              : String(pageRequest.cursor.orderValue),
            id: pageRequest.cursor.documentId
          }
        : null;
      const payload = await creditLedgerDoor(
        c.env.DB,
        garageId,
        kindFilter || null,
        pageRequest.pageSize,
        cursor,
        pageRequest.scope,
        user?.role === 'admin'
      );
      return c.json({ success: true, data: payload.entries, hasMore: payload.hasMore, nextCursor: payload.nextCursor });
    } catch (error: any) {
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  });
}
