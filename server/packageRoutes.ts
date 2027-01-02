/**
 * Subscription-package routes (owner decision 2026-12-19) — the whole
 * billing surface after credits. Renewal requests go DIRECTLY from the
 * garage owner to the admin (owner decision 2027-01, no delegate middleman):
 *   GET  /api/packages                          — the catalog (any signed-in role)
 *   POST /api/admin/packages                    — the admin saves the catalog
 *   POST /api/admin/activate-package            — admin puts days on a garage
 *   POST /api/garages/package-requests          — the garage asks the admin to activate a package
 *   POST /api/admin/package-requests/:id/approve|reject
 *   GET  /api/admin/income/summary              — lifetime money-in (package sales)
 *   GET  /api/admin/income/history              — income history rows (paged)
 *   GET  /api/garages/package-sales             — the garage's own purchase history (paged)
 *   GET  /api/admin/garage-sales                — admin reads any garage's purchase history (paged)
 */

import type { WorkerApp, WorkerUser } from './cloudflareWorker';
import { enforceWorkerFinancialRateLimit } from './financialRateLimit';
import { requireWorkerAuth } from './sessionInfrastructure';
import { withAdmin } from './routes/combinators';
import { validateId, validateIdempotencyKey, validateNumber, sanitizePayload } from './validation';
import { normalizePhone } from './pinCrypto';
import { createRequestFingerprint } from './idempotencyKeys';
import { parsePackageCatalog, packageDaysRemaining, parsePackageCatalogJson } from './domain/packages';
import {
  activatePackageDoor, approveGaragePaymentRequestDoor, createGaragePaymentRequestDoor,
  decodePackageSalesCursor,
  listGaragePackageSalesD1, listPackageSalesD1, listPackagesD1,
  queryAdminGaragePaymentRequestsD1, rejectGaragePaymentRequestDoor, savePackageCatalogD1,
  totalPackageRevenueD1
} from './db/writePort/packageWrites';
import { bumpSystemConfigCacheVersion } from './systemConfigCache';
import type { ErrorLike } from './errors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

const PACKAGE_ERROR_STATUS: Record<string, ContentfulStatusCode> = {
  GARAGE_NOT_FOUND: 404,
  PACKAGE_NOT_FOUND: 404,
  REQUEST_NOT_FOUND: 404,
  GARAGE_NOT_APPROVED: 409,
  REQUEST_ALREADY_PENDING: 409,
  REQUEST_NOT_PENDING: 409,
  GARAGE_DELETION_IN_PROGRESS: 409,
  PACKAGES_MUST_BE_LIST: 400,
  TOO_MANY_PACKAGES: 400,
  INVALID_PACKAGE_NAME: 400,
  INVALID_PACKAGE_DAYS: 400,
  INVALID_PACKAGE_PRICE: 400,
  INVALID_PACKAGE_COMMISSION: 400,
  DUPLICATE_PACKAGE_ID: 400,
  INVALID_SENDER_PHONE: 400,
  INVALID_IDEMPOTENCY_KEY: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  IDEMPOTENCY_KEY_REUSE: 500,
  PACKAGE_ACTIVATE_BUSY: 503,
  D1_NOT_CONFIGURED: 500
};

function packageErrorResponse(error: string) {
  return { success: false, error, message: error };
}

type ActivatePackageBody = {
  garageId?: string;
  packageId?: string;
  idempotencyKey?: string;
};

/**
 * The sender phone the garage owner transferred from. Egyptian mobile
 * numbers only — normalized to plain digits and pattern-checked; the admin
 * uses it to find the actual transfer. Stored on the request row verbatim
 * (normalized) so the admin sees exactly what the owner entered.
 */
function normalizeSenderPhone(raw: unknown): string {
  const normalized = normalizePhone(typeof raw === 'string' ? raw : '');
  return /^01[0125]\d{8}$/.test(normalized) ? normalized : '';
}

export function registerPackageRoutes(app: WorkerApp): void {
  // The catalog — every signed-in role may READ it (the garage's package
  // card and the payment-request form both render from this one list).
  app.get('/api/packages', requireWorkerAuth, async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const packages = await listPackagesD1(c.env.DB);
    return c.json({ success: true, packages });
  });

  // The admin saves the WHOLE catalog in one call (create/edit/retire).
  app.post('/api/admin/packages', requireWorkerAuth, enforceWorkerFinancialRateLimit, withAdmin(async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const body = await c.req.json().catch(() => ({}));
    let packages;
    try {
      packages = parsePackageCatalog(body?.packages);
    } catch (error: unknown) {
      return c.json(packageErrorResponse((error as ErrorLike | null | undefined)?.code || 'INVALID_PACKAGES'), 400);
    }
    await savePackageCatalogD1(c.env.DB, packages);
    // The catalog rides the system-config edge cache — bump the version board
    // so every colo drops its stale copy (same mechanism as update-system-config).
    const versionBoard = c.env.PIN_RATE_LIMITER;
    if (versionBoard) await bumpSystemConfigCacheVersion(versionBoard);
    return c.json({ success: true, packages });
  }));

  // Admin puts days on a garage directly (walk-in sale). No delegate
  // attribution is accepted from the browser (owner decision 2027-01).
  app.post('/api/admin/activate-package', requireWorkerAuth, enforceWorkerFinancialRateLimit, withAdmin(async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const body = await c.req.json().catch(() => ({}));
    const sanitized = sanitizePayload<ActivatePackageBody>(body, ['garageId', 'packageId', 'idempotencyKey'], false);
    let garageId: string;
    let packageId: string;
    try {
      garageId = validateId(sanitized.garageId, 'garageId', true)!;
      packageId = validateId(sanitized.packageId, 'packageId', true)!;
    } catch {
      return c.json(packageErrorResponse('GARAGE_ID_AND_PACKAGE_ID_REQUIRED'), 400);
    }
    let idempotencyKey: string | null;
    try {
      idempotencyKey = validateIdempotencyKey(
        sanitized.idempotencyKey || c.req.header('idempotency-key') || c.req.header('x-idempotency-key')
      );
    } catch {
      return c.json(packageErrorResponse('INVALID_IDEMPOTENCY_KEY'), 400);
    }
    if (!idempotencyKey) return c.json(packageErrorResponse('IDEMPOTENCY_KEY_REQUIRED'), 400);

    const user = c.get('user') as WorkerUser;
    const outcome = await activatePackageDoor(c.env.DB, {
      garageId,
      packageId,
      actorUid: user?.uid ?? null,
      actorRole: 'admin',
      idempotencyKey,
      requestFingerprint: createRequestFingerprint({ garageId, packageId })
    });
    if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
    if (outcome.status === 'reuse-error') return c.json(packageErrorResponse('IDEMPOTENCY_KEY_REUSE'), 500);
    if (outcome.status === 'not-found') {
      return c.json(packageErrorResponse(outcome.error), PACKAGE_ERROR_STATUS[outcome.error] ?? 404);
    }
    return c.json(outcome.resultData);
  }));

  // ── Garage: send a renewal payment request straight to the admin ─────
  // The request alone does not prove payment — the admin verifies the
  // actual transfer and approves or rejects. The garage comes from the
  // session's entityId (never the body), so a garage can only ever create
  // requests for itself.
  app.post('/api/garages/package-requests', requireWorkerAuth, enforceWorkerFinancialRateLimit, async (c) => {
    const user = c.get('user') as WorkerUser;
    if (user?.role !== 'garage' || !user.entityId) {
      return c.json(packageErrorResponse('FORBIDDEN: Garage role required'), 403);
    }
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const body = await c.req.json().catch(() => ({}));
    const sanitized = sanitizePayload(body, ['packageId', 'senderPhone', 'idempotencyKey'], false);
    let packageId: string;
    try {
      packageId = validateId(sanitized.packageId, 'packageId', true)!;
    } catch {
      return c.json(packageErrorResponse('PACKAGE_ID_REQUIRED'), 400);
    }
    const senderPhone = normalizeSenderPhone(sanitized.senderPhone);
    if (!senderPhone) return c.json(packageErrorResponse('INVALID_SENDER_PHONE'), 400);
    let idempotencyKey: string | null;
    try {
      idempotencyKey = validateIdempotencyKey(
        sanitized.idempotencyKey || c.req.header('idempotency-key') || c.req.header('x-idempotency-key')
      );
    } catch {
      return c.json(packageErrorResponse('INVALID_IDEMPOTENCY_KEY'), 400);
    }

    const outcome = await createGaragePaymentRequestDoor(c.env.DB, {
      garageId: user.entityId,
      packageId,
      senderPhone,
      idempotencyKey,
      actorUid: user?.uid ?? null,
      requestFingerprint: createRequestFingerprint({ garageId: user.entityId, packageId, senderPhone })
    });
    if (!outcome.ok) {
      return c.json(packageErrorResponse(outcome.error), PACKAGE_ERROR_STATUS[outcome.error] ?? 400);
    }
    return c.json({ success: true, id: outcome.id });
  });

  // ── Admin decides a garage payment request ───────────────────────────
  app.post('/api/admin/package-requests/:id/approve', requireWorkerAuth, enforceWorkerFinancialRateLimit, withAdmin(async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    let requestId: string;
    try {
      requestId = validateId(c.req.param('id'), 'requestId', true)!;
    } catch {
      return c.json(packageErrorResponse('REQUEST_ID_REQUIRED'), 400);
    }
    let idempotencyKey: string | null;
    try {
      idempotencyKey = validateIdempotencyKey(c.req.header('idempotency-key') || c.req.header('x-idempotency-key'));
    } catch {
      return c.json(packageErrorResponse('INVALID_IDEMPOTENCY_KEY'), 400);
    }
    if (!idempotencyKey) return c.json(packageErrorResponse('IDEMPOTENCY_KEY_REQUIRED'), 400);
    const user = c.get('user') as WorkerUser;
    const outcome = await approveGaragePaymentRequestDoor(c.env.DB, {
      requestId,
      actorUid: user?.uid ?? null,
      idempotencyKey
    });
    if (outcome.status === 'request-not-found') return c.json(packageErrorResponse('REQUEST_NOT_FOUND'), 404);
    if (outcome.status === 'request-not-pending') return c.json(packageErrorResponse('REQUEST_NOT_PENDING'), 409);
    if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as Record<string, unknown> | null) || { success: true });
    if (outcome.status === 'reuse-error') return c.json(packageErrorResponse('IDEMPOTENCY_KEY_REUSE'), 500);
    if (outcome.status === 'not-found') {
      return c.json(packageErrorResponse(outcome.error), PACKAGE_ERROR_STATUS[outcome.error] ?? 404);
    }
    return c.json(outcome.resultData);
  }));

  app.post('/api/admin/package-requests/:id/reject', requireWorkerAuth, enforceWorkerFinancialRateLimit, withAdmin(async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    let requestId: string;
    try {
      requestId = validateId(c.req.param('id'), 'requestId', true)!;
    } catch {
      return c.json(packageErrorResponse('REQUEST_ID_REQUIRED'), 400);
    }
    const body = await c.req.json().catch(() => ({}));
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) || null : null;
    const user = c.get('user') as WorkerUser;
    const outcome = await rejectGaragePaymentRequestDoor(c.env.DB, {
      requestId,
      reason,
      actorUid: user?.uid ?? null
    });
    if (outcome.status === 'request-not-found') return c.json(packageErrorResponse('REQUEST_NOT_FOUND'), 404);
    if (outcome.status === 'request-not-pending') return c.json(packageErrorResponse('REQUEST_NOT_PENDING'), 409);
    return c.json({ success: true });
  }));

  // The garage's own purchase history (the "تاريخ الباقات" page). A garage can
  // only ever read its own sales — the garage id comes from the session's
  // entityId (the canonical entity identity, same as every other entity-scoped
  // route), never from the query string and never from `uid`, which is the
  // device bootstrap identity and does not equal the garage id in production.
  app.get('/api/garages/package-sales', requireWorkerAuth, async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const user = c.get('user') as WorkerUser;
    if (user?.role !== 'garage' || !user?.entityId) {
      return c.json(packageErrorResponse('FORBIDDEN'), 403);
    }
    const limit = Math.min(100, Math.max(1, validateNumber(c.req.query('limit') ?? 50, 'limit', { min: 1, max: 100, integerOnly: true })));
    const cursor = decodePackageSalesCursor(c.req.query('before'));
    const { sales, hasMore, nextCursor } = await listGaragePackageSalesD1(c.env.DB, user.entityId, limit, cursor);
    return c.json({
      success: true,
      sales,
      hasMore,
      nextCursor
    });
  });

  // The admin's view of one garage's purchase history (the garage-details
  // page shows the last sales under the charging buttons). Same composite
  // cursor contract as the garage's own list; the garageId comes from the
  // query and is validated — admins only.
  app.get('/api/admin/garage-sales', requireWorkerAuth, withAdmin(async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const garageId = validateId(c.req.query('garageId'), 'garageId', true);
    const limit = Math.min(100, Math.max(1, validateNumber(c.req.query('limit') ?? 5, 'limit', { min: 1, max: 100, integerOnly: true })));
    const cursor = decodePackageSalesCursor(c.req.query('before'));
    const { sales, hasMore, nextCursor } = await listGaragePackageSalesD1(c.env.DB, garageId, limit, cursor);
    return c.json({
      success: true,
      sales,
      hasMore,
      nextCursor
    });
  }));

  // Admin income (الدخل) — rebuilt on package_sales after the credit model
  // was retired. Same response shape the client service has always consumed,
  // so the Income page and its print/CSV export keep working unchanged.
  // The "sold through a delegate" note reflects the row's stored historical
  // attribution only — new sales carry no delegate id (owner decision 2027-01).
  app.get('/api/admin/income/summary', requireWorkerAuth, withAdmin(async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const total = await totalPackageRevenueD1(c.env.DB);
    return c.json({ success: true, totalIncomeEgp: total });
  }));

  app.get('/api/admin/income/history', requireWorkerAuth, withAdmin(async (c) => {
    if (!c.env.DB) return c.json(packageErrorResponse('D1_NOT_CONFIGURED'), 500);
    const limit = Math.min(100, Math.max(1, validateNumber(c.req.query('limit') ?? 50, 'limit', { min: 1, max: 100, integerOnly: true })));
    const cursor = decodePackageSalesCursor(c.req.query('cursor'));
    const { sales, hasMore, nextCursor } = await listPackageSalesD1(c.env.DB, limit, cursor);
    const rows = sales.map((sale) => ({
      id: sale.id,
      garageId: sale.garageId,
      garageName: sale.garageName,
      occurredAt: new Date(sale.createdAt).toISOString(),
      paymentAmountEgp: sale.priceEgp,
      amount: sale.days,
      packageName: sale.packageName,
      days: sale.days,
      source: 'package_sale',
      reason: sale.delegateId ? 'بيع عبر مندوب' : undefined
    }));
    return c.json({
      success: true,
      rows,
      hasMore,
      nextCursor
    });
  }));
}

// Re-exported for the pending-queues route (admin Requests view badge).
export { queryAdminGaragePaymentRequestsD1, packageDaysRemaining, parsePackageCatalogJson };
