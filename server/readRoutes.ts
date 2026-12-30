import type { WorkerApp, WorkerUser } from './cloudflareWorker';
import { requireWorkerAuth } from './sessionInfrastructure';
import { ValidationError } from './validation';
import { normalizePhone } from './pinCrypto';
import { mapDomainErrorToStatus } from './routes/helpers';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { PAYMENT_WALLET_NUMBER_MAX_LENGTH, SUPPORT_PHONE_MAX_LENGTH } from './domain/limits';
import { loadSystemConfigCached, bumpSystemConfigCacheVersion } from './systemConfigCache';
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

    if (body.subscriptionPrices !== undefined || body.defaultTrialDays !== undefined || body.monthlySubscribersFlatFee !== undefined || body.monthlySubscribersSurchargePercent !== undefined || body.creditRate !== undefined || body.referralFeePerRenewal !== undefined || body.delegateMonthlyCommission !== undefined) {
      throw new ValidationError('Retired configuration field', 'RETIRED_CONFIG_FIELD', 400);
    }
    if (body.paymentWalletNumber !== undefined) {
      if (typeof body.paymentWalletNumber !== 'string') {
        throw new ValidationError('Invalid paymentWalletNumber', 'INVALID_PAYMENT_WALLET_NUMBER', 400);
      }
      const normalized = normalizePhone(body.paymentWalletNumber);
      if (normalized.length > PAYMENT_WALLET_NUMBER_MAX_LENGTH) {
        throw new ValidationError('Invalid paymentWalletNumber', 'INVALID_PAYMENT_WALLET_NUMBER', 400);
      }
      updatePayload.paymentWalletNumber = normalized;
    }
    if (body.supportPhone !== undefined) {
      if (typeof body.supportPhone !== 'string') {
        throw new ValidationError('Invalid supportPhone', 'INVALID_SUPPORT_PHONE', 400);
      }
      const normalized = normalizePhone(body.supportPhone);
      if (normalized.length > SUPPORT_PHONE_MAX_LENGTH) {
        throw new ValidationError('Invalid supportPhone', 'INVALID_SUPPORT_PHONE', 400);
      }
      updatePayload.supportPhone = normalized;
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

    // Firebase erasure PR 2 (2026-12-08): the Firestore fallback branch was
    // deleted. D1 is the only backend; the system_config/global doc is now
    // the system_config/global row in D1.
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    await upsertSystemConfigFields(c.env.DB, updatePayload);

    // Auto-sync (owner-approved perf plan 2026-11-21): bump the version board
    // so every colo's 30-day cache copy is invalid immediately. MUST NOT fail
    // the save: a failed bump only means colos self-warm on next read (the
    // cache-miss path in loadSystemConfigCached re-populates). The manual
    // "sync now" button was removed (chat 2026-12-16) — the auto-bump is the
    // single reliability mechanism.
    try {
      const ns = c.env?.PIN_RATE_LIMITER;
      if (ns) await bumpSystemConfigCacheVersion(ns);
    } catch (syncErr) {
      console.warn('[Worker Admin] config cache version bump after save failed:', syncErr);
    }
    return c.json({ success: true });
  } catch (e: unknown) {
    console.error('[Worker Admin] Error in update-system-config:', e);
    const { statusCode, code, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, code, error: message, statusCode }, statusCode);
  }
}));

// Route: GET /api/admin/delegates — paginated delegates list for the admin panel.
// Returns delegates without PIN/hash fields. Admin-only.
// Called by getAdminDelegatesPage in delegateService.ts.
app.get('/api/admin/delegates', requireWorkerAuth, withErrorHandler(withAdmin(async (c) => {
  // Simple cursor pagination: cursor is base64(`${createdAtMillis},${docId}`).
  const limitParam = parseInt(c.req.query('limit') || '50', 10);
  const pageSize = Number.isSafeInteger(limitParam) && limitParam > 0 && limitParam <= 100 ? limitParam : 50;
  const cursor = c.req.query('cursor') || null;

  let cursorCreatedAt: number | null = null;
  let cursorId: string | null = null;
  if (cursor) {
    if (cursor.length > 4096) {
      return c.json({ success: false, error: 'INVALID_PAGE_CURSOR' }, 400);
    }
    try {
      const decoded = atob(cursor);
      const commaIdx = decoded.lastIndexOf(',');
      const parsedCreatedAt = commaIdx > 0 ? Number(decoded.substring(0, commaIdx)) : NaN;
      const parsedId = commaIdx > 0 ? decoded.substring(commaIdx + 1) : '';
      if (!Number.isFinite(parsedCreatedAt) || !parsedId) {
        return c.json({ success: false, error: 'INVALID_PAGE_CURSOR' }, 400);
      }
      cursorCreatedAt = parsedCreatedAt;
      cursorId = parsedId;
    } catch {
      return c.json({ success: false, error: 'INVALID_PAGE_CURSOR' }, 400);
    }
  }

  // Firebase erasure PR 2 (2026-12-08): the Firestore fallback branch was
  // deleted. D1 is the only backend; the delegates collection is now the
  // delegates table in D1.
  if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
  const payload = await listDelegatesDoor(
    c.env.DB,
    pageSize,
    cursorCreatedAt !== null && cursorId ? { createdAt: cursorCreatedAt, id: cursorId } : null
  );
  return c.json({ success: true, ...payload });
}), 'Read'));
}
