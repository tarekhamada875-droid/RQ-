/**
 * Credit read routes — per-garage credit price (POST credit-rate) and the
 * scoped, paginated credit history (GET credit-ledger). Split from
 * creditGrantRoutes.ts (F1, pure moves).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb, FieldValue } from '../firebaseAdmin';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateId, validateNumber, sanitizePayload } from '../validation';
import { roundCreditRateForStorage } from '../domain/creditRateStorage';
import { CREDIT_PRICE_MAX, CREDIT_PRICE_MIN } from '../domain/limits';
import { mapDomainErrorToStatus } from '../routes/helpers';
import { withAdmin } from '../routes/combinators';
import { parseFirestorePageRequest, firestorePageStartAfter, buildFirestorePage } from '../firestorePagination';
import { resolveDataBackend } from '../dataBackend';
import { creditLedgerDoor } from '../db/readPort/creditLedgerReads';
import { getGarageDoc } from '../db/repos/garages';
import { runStmt } from '../db/repos/rows';

export function registerCreditReadRoutes(app: WorkerApp): void {
  // -- Per-garage credit price (admin-only; preset-only in the UI) -------------
  // Owner decision 2026-11-18: each prepaid garage can carry its own
  // EGP-per-credit price, chosen by the admin from the same preset list as the
  // global screen. Storage keeps the inverse (credits-per-EGP) in
  // garages/{id}.creditRateOverride — mirroring system_config/global.creditRate —
  // so the grant transaction keeps a single conversion formula. Clearing the
  // override returns the garage to the global rate. Garages never see this
  // value: they receive balance silently, exactly as before. Profile updates
  // via /api/garages/update use a field whitelist + update(), so they can
  // neither set nor wipe this field — this endpoint is the only writer.
  app.post('/api/garages/:id/credit-rate', requireWorkerAuth, withAdmin(async (c) => {
    try {
      const garageId = validateId(c.req.param('id'), 'garageId', true);
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const sanitized = sanitizePayload(body, ['egpPerCredit', 'clear'], false);
      if (resolveDataBackend(c.env) === 'd1') {
        if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
        const garageRow = await getGarageDoc(c.env.DB, garageId);
        if (!garageRow) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
        if (garageRow.billingModel !== 'prepaid_credits') {
          return c.json({ success: false, error: 'GARAGE_NOT_PREPAID' }, 400);
        }
        if (sanitized.clear === true) {
          // Absence is the "follows the global price" state — NULL column.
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
      }
      const garageRef = adminDb.doc(`garages/${garageId}`);
      const garageSnap = await garageRef.get();
      if (!garageSnap.exists) return c.json({ success: false, error: 'GARAGE_NOT_FOUND' }, 404);
      if (garageSnap.data()?.billingModel !== 'prepaid_credits') {
        return c.json({ success: false, error: 'GARAGE_NOT_PREPAID' }, 400);
      }
      if (sanitized.clear === true) {
        // Remove the override entirely — absence is the "follows the global
        // price" state, so the garage automatically tracks future global changes.
        await garageRef.update({ creditRateOverride: FieldValue.delete(), updatedAt: new Date() });
        return c.json({ success: true, cleared: true });
      }
      const egpPerCredit = validateNumber(sanitized.egpPerCredit, 'egpPerCredit', { min: CREDIT_PRICE_MIN, max: CREDIT_PRICE_MAX });
      // P0-2 storage convention: both writers round the credits-per-EGP rate to
      // 12 decimals (see server/domain/creditRateStorage.ts).
      const creditRate = roundCreditRateForStorage(1 / egpPerCredit);
      if (!Number.isFinite(creditRate) || creditRate <= 0) {
        return c.json({ success: false, error: 'INVALID_CREDIT_RATE' }, 400);
      }
      await garageRef.update({ creditRateOverride: creditRate, updatedAt: new Date() });
      return c.json({ success: true, cleared: false, creditRate, egpPerCredit });
    } catch (error: any) {
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  }, { error: 'ADMIN_ONLY' }));

  // Admin and the garage owner can inspect the same scoped, read-only credit history.
  //
  // PERF (owner debug audit 2026-11-17, finding F5): the recharge-history screen
  // only renders `paid_grant` rows but used to download EVERY ledger kind
  // (deductions, renewals, corrections, ...) — the measured response was 24KB
  // with most of it discarded client-side. `?kind=` filters on the server so
  // only the requested kinds cross the wire. Firestore may require a composite
  // index for (garageId, kind, occurredAt); until it exists the filtered query
  // can fail with FAILED_PRECONDITION, in which case we fall back to the
  // original unfiltered page (correct data, just bigger) so the screen never
  // breaks. The index definition is in firestore.indexes.json.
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

      if (resolveDataBackend(c.env) === 'd1') {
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
      }

      const collection = adminDb.collection('credit_ledger');
      const buildQuery = (withKind: boolean) => {
        let q = collection.where('garageId', '==', garageId);
        if (withKind) q = q.where('kind', '==', kindFilter);
        q = q.orderBy('occurredAt', 'desc').orderBy('__name__', 'desc');
        return firestorePageStartAfter(q, collection, pageRequest.cursor);
      };
      let snapshot;
      let usedKindIndex = false;
      if (kindFilter) {
        try {
          snapshot = await buildQuery(true).limit(pageRequest.pageSize + 1).get();
          usedKindIndex = true;
        } catch (indexError: any) {
          // FAILED_PRECONDITION (code 9) = composite index not built yet.
          const isIndexError = indexError?.code === 9 || /index/i.test(String(indexError?.message || ''));
          if (!isIndexError) throw indexError;
          console.warn('[credit-ledger] kind-filtered query needs the composite index yet; falling back to unfiltered page');
        }
      }
      if (!snapshot) {
        const unfiltered = collection.where('garageId', '==', garageId).orderBy('occurredAt', 'desc').orderBy('__name__', 'desc');
        const q = firestorePageStartAfter(unfiltered, collection, pageRequest.cursor);
        snapshot = await q.limit(pageRequest.pageSize + 1).get();
      }
      const page = buildFirestorePage(snapshot.docs, pageRequest, 'occurredAt');
      const entries = page.documents.map((doc: any) => {
        const row = doc.data() || {};
        const common = { id: doc.id, entryId: row.entryId, garageId: row.garageId, kind: row.kind, amount: row.amount, balanceBefore: row.balanceBefore, balanceAfter: row.balanceAfter, occurredAt: row.occurredAt };
        return user?.role === 'admin' ? { ...common, paymentAmountEgp: row.paymentAmountEgp, actorUid: row.actorUid, actorRole: row.actorRole, reason: row.reason, idempotencyKey: row.idempotencyKey, source: row.source } : common;
      }).filter((row: any) => usedKindIndex || !kindFilter || row.kind === kindFilter);
      return c.json({ success: true, data: entries, hasMore: page.hasMore, nextCursor: page.nextCursor });
    } catch (error: any) {
      const { statusCode, message } = mapDomainErrorToStatus(error);
      return c.json({ success: false, error: message }, statusCode as any);
    }
  });
}
