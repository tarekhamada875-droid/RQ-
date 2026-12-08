import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { isGrowthCleanupWindow } from './growthCleanup';
import { withTraceContext } from './operationTrace';
import { buildFirestorePage, firestorePageStartAfter, parseFirestorePageRequest } from './firestorePagination';
import { registerReadRoutes } from './readRoutes';
import { registerVehicleRoutes } from './vehicleRoutes';
import { registerSubscriberRoutes } from './subscriberRoutes';
import { registerFinancialRoutes } from './financialRoutes';
import { registerGarageRoutes } from './garageRoutes';
import { registerCreditRequestRoutes } from './creditRequestRoutes';
import { registerAdminPendingQueues } from './adminPendingQueues';
import { registerIncomeRoutes } from './incomeRoutes';

import { PinRateLimiterNamespace } from './workerPinRateLimiter';
import type { D1TestDatabase } from './db/testD1';

// Extracted modules (split from this file in the round-18 refactor).
import { requireWorkerAuth, SESSION_IDLE_EXPIRY_MS } from './sessionInfrastructure';
import { registerSessionRoutes } from './workerSessionRoutes';
import { resolveDataBackend } from './dataBackend';
import { sweepExpiredSessionsD1 } from './db/writePort/sessionWrites';
import { runNightlyTtlCleanupD1 } from './db/writePort/ttlCleanupWrites';
import { registerFoundationRoutes } from './workerFoundationRoutes';

export { PinRateLimiterDurableObject } from './workerPinRateLimiter';

export interface WorkerUser {
  uid: string;
  role: string;
  garageId?: string | null;
  entityId?: string;
  displayName?: string;
}

export async function readWorkerFirestorePage(query: any, collection: any, pageRequest: ReturnType<typeof parseFirestorePageRequest>, orderField = 'createdAt') {
  const orderedQuery = query.orderBy(orderField, 'desc').orderBy('__name__', 'desc');
  const afterCursor = firestorePageStartAfter(orderedQuery, collection, pageRequest.cursor);
  const snapshot = await afterCursor.limit(pageRequest.pageSize + 1).get();
  return buildFirestorePage(snapshot.docs, pageRequest, orderField);
}

const workerApp = new Hono<{
  Bindings: {
    ENVIRONMENT?: string;
    FIREBASE_PROJECT_ID?: string;
    FIREBASE_DATABASE_ID?: string;
    ALLOWED_ORIGINS?: string;
    BACKEND_OPERATOR_TOKEN?: string;
    SESSION_TOKEN_SECRET?: string;
    SPIKE_DIAGNOSTIC_TOKEN?: string;
    SPIKE_ENVIRONMENT_ALLOWLIST?: string;
    WORKER_VERSION?: string;
    WORKER_COMMIT_SHA?: string;
    PIN_RATE_LIMITER?: PinRateLimiterNamespace;
    DB?: D1TestDatabase;
  };
  Variables: {
    correlationId: string;
    operationId: string;
    user?: WorkerUser;
  };
}>();
export type WorkerApp = typeof workerApp;
let configuredAllowedOrigins = '';


function isAllowedWorkerOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  const normalized = origin.replace(/\/+$/, '');
  const configured = configuredAllowedOrigins.split(',').map((value) => value.trim().replace(/\/+$/, '')).filter(Boolean);
  if (configured.includes(normalized)) return true;
  return new Set(['https://rq-acg.pages.dev']).has(normalized);
}

const FINANCIAL_RATE_LIMIT_MAX_REQUESTS = 30;
const FINANCIAL_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * D1-backed financial rate limiter (Firebase erasure PR 1, 2026-12-08).
 *
 * Previously this wrote to Firestore's rate_limits collection via
 * adminDb.runTransaction on EVERY money operation — the last Firestore write
 * in the hot path after the D1 cutover. If Firestore was unreachable (frozen
 * project, revoked service account, quota), every check-in / check-out /
 * credit grant returned 503 RATE_LIMITER_UNAVAILABLE. This was the active bug.
 *
 * Now uses the D1 rate_limits table (already in the 0001_initial.sql schema).
 * The table has (id, count, resetAt, expiresAt) — id is a SHA-256 of the
 * rate-limit key, count is the sliding-window counter, resetAt/expiresAt are
 * epoch-ms. The read-check-write is NOT wrapped in a D1 transaction (D1 has
 * no interactive transactions); a rare concurrent double-count is acceptable
 * for a soft 30/min limit — the worst case is 31 requests in a window, which
 * is harmless. The old Firestore version's transaction was about consistency,
 * not strict correctness.
 *
 * Fail-open: if D1 is not bound or the query throws, the limiter lets the
 * request through. A rate limiter should never block legitimate traffic due
 * to its own infrastructure failure — the old 503 behavior was the bug.
 */
async function consumeWorkerFinancialRateLimitD1(db: unknown, key: string, now: number): Promise<boolean> {
  const d1 = db as any;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`fin:${key}`));
  const id = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const resetAt = now + FINANCIAL_RATE_LIMIT_WINDOW_MS;

  // Read the current record.
  const row = await d1.prepare('SELECT count, resetAt FROM rate_limits WHERE id = ?').bind(id).first();

  // No record or expired window — start a new window at count 1.
  if (!row || now > Number(row.resetAt)) {
    await d1.prepare(
      'INSERT OR REPLACE INTO rate_limits (id, count, resetAt, expiresAt) VALUES (?, 1, ?, ?)'
    ).bind(id, resetAt, resetAt).run();
    return true;
  }

  // Limit exceeded.
  if (Number(row.count) >= FINANCIAL_RATE_LIMIT_MAX_REQUESTS) {
    return false;
  }

  // Increment the count.
  await d1.prepare(
    'UPDATE rate_limits SET count = count + 1 WHERE id = ?'
  ).bind(id).run();
  return true;
}

export async function enforceWorkerFinancialRateLimit(c: any, next: () => Promise<void>) {
  const user = c.get('user');
  const environment = String(c.env?.ENVIRONMENT || 'production').trim() || 'production';
  const actorKey = user?.uid || c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
  const key = environment === 'production' ? actorKey : `${environment}:${actorKey}`;
  const d1 = resolveDataBackend(c.env) === 'd1' ? c.env?.DB : null;

  // Fail-open: no D1 binding means the limiter can't run. Let the request
  // through rather than blocking money ops (the old Firestore-based limiter
  // returned 503 here, which was the bug). In production wrangler.deploy.toml
  // always binds DB.
  if (!d1) {
    await next();
    return;
  }

  try {
    const allowed = await consumeWorkerFinancialRateLimitD1(d1, key, Date.now());
    if (!allowed) {
      const correlationId = c.get('correlationId');
      return c.json({
        success: false,
        error: 'TOO_MANY_REQUESTS: Rate limit exceeded. Please try again in 1 minute.',
        code: 'RATE_LIMIT_EXCEEDED',
        statusCode: 429,
        timestamp: new Date().toISOString(),
        ...(correlationId ? { correlationId } : {})
      }, 429);
    }
  } catch (error) {
    // Fail-open on D1 errors too — log but don't block.
    console.error(`[Worker Garage] Financial rate limiter D1 error for ${c.req.path}:`, error);
  }

  await next();
}

// 1. Per-request middleware: CORS origin config only.
// Firebase erasure PR 1 (2026-12-08): the initializeFirebaseAdmin(c.env) call
// that lived here was deleted. With DATA_BACKEND=d1, no route touches adminDb,
// so the lazy init never fires. The Firestore rollback path (DATA_BACKEND=
// firestore) is removed — the project is committed to D1.
workerApp.use('*', async (c, next) => {
  if (c.env) {
    configuredAllowedOrigins = c.env.ALLOWED_ORIGINS || '';
  }
  await next();
});

// 2. Correlation and Operation ID Middleware
workerApp.use('*', async (c, next) => {
  const correlationId = c.req.header('x-correlation-id') || c.req.header('x-request-id') || `corr_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const operationId = c.req.header('x-operation-id') || `op_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

  c.set('correlationId', correlationId);
  c.set('operationId', operationId);

  await withTraceContext({ correlationId, operationId }, next);

  c.res.headers.set('X-Correlation-ID', correlationId);
  c.res.headers.set('X-Operation-ID', operationId);
});

// 2b. DEBUG INSTRUMENTATION (owner full-project debug session, 2026-11-17).
// Wraps every request: measures server-side processing time and payload
// sizes, publishes them as X-Debug-* response headers (the frontend debug
// recorder reads these so ONE exported file contains both client and server
// timings), and emits one structured console line per request for Cloudflare
// logs (visible via `wrangler tail` / dashboard). Purely observational:
// never short-circuits, never mutates the body, and all failures inside it
// are swallowed so traffic is unaffected. (The per-request log line was
// removed by the 2026-11-21 audit; headers stay for the client debug recorder.)
workerApp.use('*', async (c, next) => {
  const debugStartedAt = Date.now();
  await next();
  try {
    const debugServerMs = Date.now() - debugStartedAt;
    const debugReqBytes = Number(c.req.header('content-length') || '') || null;
    const debugResBytes = Number(c.res?.headers?.get?.('content-length') || '') || null;
    c.res.headers.set('X-Debug-Server-Ms', String(debugServerMs));
    if (debugReqBytes !== null) c.res.headers.set('X-Debug-Req-Bytes', String(debugReqBytes));
    if (debugResBytes !== null) c.res.headers.set('X-Debug-Res-Bytes', String(debugResBytes));
  } catch {
    // Debug telemetry must never break real traffic.
  }
});

// 3. Global Error Normalization
workerApp.onError((err, c) => {
  const correlationId = c.get('correlationId') || `corr_${Date.now()}`;
  console.error(`[Worker Error] [${correlationId}]:`, err);
  const status = (err as any).statusCode || (err as any).status || 500;
  c.res.headers.set('X-Correlation-ID', correlationId);
  return c.json({
    success: false,
    error: err.message || 'INTERNAL_SERVER_ERROR',
    statusCode: status,
    correlationId,
    timestamp: new Date().toISOString()
  }, status);
});

// 4. Scoped CORS Middleware conforming to RQ security spec (no wildcard for authenticated operations)
workerApp.use('*', cors({
  origin: (origin) => {
    if (!origin) return '*';
    if (isAllowedWorkerOrigin(origin)) return origin;
    return 'https://rq-acg.pages.dev';
  },
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowHeaders: [
    'Content-Type',
    'Authorization',
    'X-Backend-Operator-Token',
    'X-Session-ID',
    'X-Correlation-ID',
    'X-Operation-ID',
    'Idempotency-Key',
    'x-idempotency-key',
    'x-app-version',
    'x-request-id'
  ],
  exposeHeaders: [
    'X-Correlation-ID',
    'X-Operation-ID',
    'Idempotency-Key',
    'x-idempotency-key',
    'x-request-id',
    'X-Debug-Server-Ms',
    'X-Debug-Req-Bytes',
    'X-Debug-Res-Bytes'
  ]
}));

// Normalize auth/authorization failures in one place so every route uses the
// same machine-readable contract, including older handlers with legacy strings.
workerApp.use('*', async (c, next) => {
  await next();
  const status = c.res.status;
  if (status !== 401 && status !== 403) return;

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await c.res.clone().json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // A legacy plain-text error still receives a stable envelope below.
  }

  const rawError = typeof body.error === 'string'
    ? body.error
    : typeof body.message === 'string'
      ? body.message
      : typeof body.code === 'string'
        ? body.code
        : status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN';
  const explicitCode = typeof body.code === 'string' ? body.code : undefined;
  const messageCode = rawError.match(/^([A-Z][A-Z0-9_]*)(?::|\b)/)?.[1];
  const code = explicitCode || messageCode || (status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN');
  const correlationId = typeof body.correlationId === 'string'
    ? body.correlationId
    : c.get('correlationId');

  const normalizedResponse = c.json({
    ...body,
    success: false,
    error: rawError,
    code,
    statusCode: status,
    ...(correlationId ? { correlationId } : {}),
    timestamp: typeof body.timestamp === 'string' ? body.timestamp : new Date().toISOString()
  }, status);
  c.res = normalizedResponse;
  return c.res;
});

// 5. Foundation routes: /api/health, /api/version, and pre-production spike endpoints.
registerFoundationRoutes(workerApp);

// 5b. Session, PIN-auth, and session-management routes (/api/auth/*).
registerSessionRoutes(workerApp);

// 6. Public and read-heavy routes are registered from a focused module.
registerReadRoutes(workerApp);

// 7. Vehicle Operations & Operational Flow (CF5)
registerVehicleRoutes(workerApp);
// 8. Subscriber Lifecycle Management (CF6)
registerSubscriberRoutes(workerApp);
// 9. Financial Transactions, Recharge Requests, Delegate Commissions & Reporting (CF7)
registerFinancialRoutes(workerApp);
// 10. Garage Management & System Hardening (CF8)
registerGarageRoutes(workerApp);
// Activity Logs Placeholder (Server generated only)
workerApp.post('/api/activity-logs/add', requireWorkerAuth, async (c) => {
  return c.json({ success: false, error: 'SERVER_GENERATED_ONLY' }, 403);
});

// All production API routes are implemented directly on the Fetch-native Hono app.

// 11. Credit Request Routes (delegate → admin credit request flow)
registerCreditRequestRoutes(workerApp);

// 11b. Admin pending queues (Phase 1 fix, owner audit 2026-12-05):
// server-authoritative pending garages + credit requests for the admin
// Requests view + tab badge — never derived from a paginated UI list.
registerAdminPendingQueues(workerApp);

// 12. Admin Income page (lifetime total + paged paid_grant history, on demand)
registerIncomeRoutes(workerApp);

export { workerApp };

// Nightly maintenance cron (wrangler.deploy.toml [triggers]). The former
// keep-warm self-ping was removed on 2026-12-03; the cron itself stays —
// the D1 session-expiry sweep and TTL cleanup depend on it.
//
// Firebase erasure PR 1 (2026-12-08): the Firestore growth-cleanup fallback
// that lived here was deleted. The project is committed to D1
// (DATA_BACKEND=d1); if D1 is not bound the cron is a no-op. The old
// Firestore path (runGrowthCleanupOncePerDay) is dead code — growthCleanup.ts
// and its Firestore calls will be deleted in PR 2 of the Firebase erasure.
export async function scheduled(_event: unknown, env: { CLEANUP_DELETE_BUDGET_PER_RUN?: string; DATA_BACKEND?: string; DB?: unknown }, ctx: { waitUntil: (p: Promise<unknown>) => void }, now: Date = new Date()) {
  if (!isGrowthCleanupWindow(now)) return;

  const d1 = resolveDataBackend(env) === 'd1' ? env.DB : null;
  if (!d1) return; // No D1 binding — cron is a no-op (D1 is the only backend).

  // D1 sweeps: expired sessions flip inactive, then the nightly index
  // retention delete runs. Both statements are idempotent.
  try {
    ctx.waitUntil(Promise.all([
      sweepExpiredSessionsD1(d1 as any, SESSION_IDLE_EXPIRY_MS),
      runNightlyTtlCleanupD1(d1 as any)
    ]).catch(() => undefined));
  } catch {
    // Cleanup is best-effort; never surface cron failures.
  }
}

export default {
  fetch: workerApp.fetch,
  scheduled
};
