import type { WorkerApp, WorkerUser } from './cloudflareWorker';
import { adminDb } from './firebaseAdmin';
import { requireWorkerAuth } from './sessionInfrastructure';
import { ValidationError, validateNumber } from './validation';
import { mapDomainErrorToStatus } from './routes/helpers';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { safeDateMillis, sanitizeDelegateDoc } from './workerReadHelpers';
import { CREDIT_PRICE_MAX, CREDIT_PRICE_MIN, PAYMENT_WALLET_NUMBER_MAX_LENGTH } from './domain/limits';
import { roundCreditRateForStorage } from './domain/creditRateStorage';
import { loadSystemConfigCached, syncSystemConfigCache } from './systemConfigCache';
import { resolveDataBackend } from './dataBackend';
import { upsertSystemConfigFields } from './db/repos/systemConfig';
import { listDelegatesDoor } from './db/readPort/adminReads';

export function registerReadRoutes(app: WorkerApp): void {

// Private route returning only the active, explicitly allowlisted config fields.
// Public-shape route (same JSON for admin/garage/delegate — see
// systemConfigCache.ts): served from the version-keyed edge cache. The role
// gate stays here so unauthenticated/unauthorized requests never touch the
// cache or Firestore (foundation test 3 pins this).
app.get('/api/system-config', requireWorkerAuth, withErrorHandler(async (c) => {
  const user = c.get('user') as WorkerUser | undefined;
  if (!user || !['admin', 'garage', 'delegate'].includes(user.role)) {
    return c.json({ success: false, error: 'FORBIDDEN' }, 403);
  }
  return loadSystemConfigCached(c);
}, 'Read'));

// Owner's "sync now" button (perf plan 2026-11-21): bumps the version board
// so EVERY colo drops its cached copy, then eagerly warms this colo with a
// fresh read. update-system-config below does the same automatically after
// every successful save; this endpoint is the manual safety hatch.

// Foundation Route: POST /api/admin/update-system-config
app.post('/api/admin/update-system-config', requireWorkerAuth, withAdmin(async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const updatePayload: Record<string, any> = {
      updatedAt: new Date()
    };

    if (body.subscriptionPrices !== undefined || body.defaultTrialDays !== undefined || body.monthlySubscribersFlatFee !== undefined || body.monthlySubscribersSurchargePercent !== undefined) {
      throw new ValidationError('Retired configuration field', 'RETIRED_CONFIG_FIELD', 400);
    }
    if (body.paymentWalletNumber !== undefined) {
      if (typeof body.paymentWalletNumber !== 'string' || body.paymentWalletNumber.length > PAYMENT_WALLET_NUMBER_MAX_LENGTH) {
        throw new ValidationError('Invalid paymentWalletNumber', 'INVALID_PAYMENT_WALLET_NUMBER', 400);
      }
      updatePayload.paymentWalletNumber = body.paymentWalletNumber.trim();
    }
    if (body.referralFeePerRenewal !== undefined) {
      updatePayload.referralFeePerRenewal = validateNumber(body.referralFeePerRenewal, 'referralFeePerRenewal', { min: 0 });
    }
    if (body.delegateMonthlyCommission !== undefined) {
      updatePayload.delegateMonthlyCommission = validateNumber(body.delegateMonthlyCommission, 'delegateMonthlyCommission', { min: 0 });
    }
    if (body.isMaintenanceMode !== undefined) {
      if (typeof body.isMaintenanceMode !== 'boolean') {
        throw new ValidationError('Invalid isMaintenanceMode', 'INVALID_IS_MAINTENANCE_MODE', 400);
      }
      updatePayload.isMaintenanceMode = body.isMaintenanceMode;
    }
    if (body.maintenanceMessage !== undefined) {
      if (typeof body.maintenanceMessage !== 'string' || body.maintenanceMessage.length > 1000) {
        throw new ValidationError('Invalid maintenanceMessage', 'INVALID_MAINTENANCE_MESSAGE', 400);
      }
      updatePayload.maintenanceMessage = body.maintenanceMessage.trim();
    }
    if (body.adminColor !== undefined) {
      if (typeof body.adminColor !== 'string' || body.adminColor.length > 32) {
        throw new ValidationError('Invalid adminColor', 'INVALID_ADMIN_COLOR', 400);
      }
      updatePayload.adminColor = body.adminColor.trim();
    }
    if (body.creditRate !== undefined) {
      // Allow 0.01 to 1000 (shared bounds in server/domain/limits.ts). Below
      // 0.01 is effectively free; above 1000 is nonsensical. Integer 1
      // (default) preserves the legacy 1 EGP = 1 credit behavior.
      // P0-2 storage convention (audit, owner-approved plan 2026-11-19):
      // both price writers round the credits-per-EGP rate to 12 decimals —
      // see server/domain/creditRateStorage.ts for why the old 2-decimal
      // rule was replaced.
      const rate = validateNumber(body.creditRate, 'creditRate', { min: CREDIT_PRICE_MIN, max: CREDIT_PRICE_MAX });
      updatePayload.creditRate = roundCreditRateForStorage(rate);
    }

    if (resolveDataBackend(c.env) === 'd1') {
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      await upsertSystemConfigFields(c.env.DB, updatePayload);
    } else {
      await adminDb.doc('system_config/global').set(updatePayload, { merge: true });
    }
    // Auto-sync (owner-approved perf plan 2026-11-21): bump the version board
    // so every colo's 30-day cache copy is invalid immediately, then warm
    // this colo. MUST NOT fail the save: a failed bump only means copies stay
    // until TTL — the owner's manual sync button retries it. The response
    // flag lets the admin UI warn when auto-sync did not go through.
    let cacheSync: 'ok' | 'failed' | 'not_configured' = 'failed';
    try {
      const syncRes = await syncSystemConfigCache(c);
      const syncBody = await syncRes.json() as { cacheSync?: string };
      cacheSync = (syncBody.cacheSync as typeof cacheSync) ?? 'failed';
    } catch (syncErr) {
      console.warn('[Worker Admin] config cache sync after save failed:', syncErr);
    }
    return c.json({ success: true, cacheSync });
  } catch (e: any) {
    console.error('[Worker Admin] Error in update-system-config:', e);
    const { statusCode, code, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, code, error: message, statusCode }, statusCode as any);
  }
}));

// Owner's manual "sync now" endpoint (perf plan 2026-11-21, dedicated admin
// settings page). Admin-only like every /api/admin/* route. Bumps the version
// board (invalidates all colos' cached copies immediately — DO reads are
// strongly consistent) and eagerly re-warms this colo with a fresh read.
app.post('/api/admin/sync-system-config-cache', requireWorkerAuth, withAdmin(async (c) => {
  try {
    return await syncSystemConfigCache(c);
  } catch (e: any) {
    console.error('[Worker Admin] Error in sync-system-config-cache:', e);
    const { statusCode, code, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, code, error: message, statusCode }, statusCode as any);
  }
}));

// Route: GET /api/admin/delegates — paginated delegates list for the admin panel.
// Returns delegates without PIN/hash fields. Admin-only.
// Called by getAdminDelegatesPage in delegateService.ts.
//
// Note (2026-11-21): the legacy /api/check-subscriber and /api/garage-summary
// routes were removed — nothing in the app called them. Subscriber lookup
// happens inside check-in / subscriber routes via lookupSubscriber, and the
// dashboard reads /api/garages/:id/dashboard-summary.
app.get('/api/admin/delegates', requireWorkerAuth, withErrorHandler(withAdmin(async (c) => {
  // Simple cursor pagination: cursor is base64(`${createdAtMillis},${docId}`).
  const limitParam = parseInt(c.req.query('limit') || '50', 10);
  const pageSize = Number.isSafeInteger(limitParam) && limitParam > 0 && limitParam <= 100 ? limitParam : 50;
  const cursor = c.req.query('cursor') || null;

  let cursorCreatedAt: number | null = null;
  let cursorId: string | null = null;
  if (cursor) {
    try {
      const decoded = atob(cursor);
      const commaIdx = decoded.lastIndexOf(',');
      if (commaIdx > 0) {
        cursorCreatedAt = Number(decoded.substring(0, commaIdx));
        cursorId = decoded.substring(commaIdx + 1);
      }
    } catch {
      return c.json({ success: false, error: 'INVALID_PAGE_CURSOR' }, 400);
    }
  }

  if (resolveDataBackend(c.env) === 'd1') {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const payload = await listDelegatesDoor(
      c.env.DB,
      pageSize,
      cursorCreatedAt !== null && cursorId ? { createdAt: cursorCreatedAt, id: cursorId } : null
    );
    return c.json({ success: true, ...payload });
  }

  const delegatesCollection = adminDb.collection('delegates');
  let delegatesQuery = delegatesCollection.orderBy('createdAt', 'desc').orderBy('__name__', 'desc');
  if (cursorCreatedAt !== null && cursorId) {
    delegatesQuery = delegatesQuery.startAfter(cursorCreatedAt, cursorId);
  }
  const delegatesSnapshot = await delegatesQuery.limit(pageSize + 1).get();
  const docs = delegatesSnapshot.docs || [];
  const hasMore = docs.length > pageSize;
  const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;
  const delegates = pageDocs.map((doc: any) => sanitizeDelegateDoc({ id: doc.id, ...doc.data() }));

  let nextCursor: string | null = null;
  if (hasMore && pageDocs.length > 0) {
    const lastDoc = pageDocs[pageDocs.length - 1];
    const lastData = lastDoc.data();
    const lastCreatedAt = safeDateMillis(lastData.createdAt);
    nextCursor = btoa(`${lastCreatedAt},${lastDoc.id}`);
  }

  // Perf audit F1: `items` used to duplicate `delegates` in every page (~50% wasted bytes).
  // Frontend reads `delegates`; the alias is no longer sent.
  return c.json({
    success: true,
    delegates,
    hasMore,
    nextCursor
  });
}), 'Read'));
}
