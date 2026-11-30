import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { adminDb, initializeFirebaseAdmin } from './firebaseAdmin';
import { isGrowthCleanupWindow, runGrowthCleanupOncePerDay } from './growthCleanup';
import { isAnonCleanupWindow, runAnonAuthCleanupOncePerDay } from './anonAuthCleanup';
import { withTraceContext } from './operationTrace';
import { buildFirestorePage, firestorePageStartAfter, parseFirestorePageRequest } from './firestorePagination';
import { registerReadRoutes } from './readRoutes';
import { registerVehicleRoutes } from './vehicleRoutes';
import { registerSubscriberRoutes } from './subscriberRoutes';
import { registerFinancialRoutes } from './financialRoutes';
import { registerGarageRoutes } from './garageRoutes';
import { registerCreditRequestRoutes } from './creditRequestRoutes';
import { registerIncomeRoutes } from './incomeRoutes';

import { PinRateLimiterNamespace } from './workerPinRateLimiter';

// Extracted modules (split from this file in the round-18 refactor).
import { requireWorkerAuth } from './sessionInfrastructure';
import { registerSessionRoutes } from './workerSessionRoutes';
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
    SPIKE_DIAGNOSTIC_TOKEN?: string;
    SPIKE_ENVIRONMENT_ALLOWLIST?: string;
    WORKER_VERSION?: string;
    WORKER_COMMIT_SHA?: string;
    PIN_RATE_LIMITER?: PinRateLimiterNamespace;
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

async function consumeWorkerFinancialRateLimit(key: string, now = Date.now(), collection = 'rate_limits'): Promise<boolean> {
  if (!adminDb) throw new Error('ADMIN_SDK_NOT_INITIALIZED');

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`fin:${key}`));
  const docId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const ref = adminDb.doc(`${collection}/${docId}`);

  return adminDb.runTransaction(async (t: any) => {
    const snap = await t.get(ref);
    const data = snap.exists ? snap.data() || {} : null;

    if (!data || now > data.resetAt) {
      t.set(ref, {
        count: 1,
        resetAt: now + FINANCIAL_RATE_LIMIT_WINDOW_MS,
        expiresAt: new Date(now + FINANCIAL_RATE_LIMIT_WINDOW_MS)
      });
      return true;
    }
    if (data.count >= FINANCIAL_RATE_LIMIT_MAX_REQUESTS) return false;

    t.update(ref, { count: data.count + 1 });
    return true;
  });
}

export async function enforceWorkerFinancialRateLimit(c: any, next: () => Promise<void>) {
  // If the Admin SDK is unavailable, each protected route retains its existing
  // unavailable-SDK response and cannot perform a business-data write.
  if (!adminDb) return next();

  const user = c.get('user');
  const environment = String(c.env?.ENVIRONMENT || 'production').trim() || 'production';
  const actorKey = user?.uid || c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
  const key = environment === 'production' ? actorKey : `${environment}:${actorKey}`;
  const collection = environment === 'production' ? 'rate_limits' : `rate_limits_${environment}_v2`;
  try {
    const allowed = await consumeWorkerFinancialRateLimit(key, Date.now(), collection);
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
    console.error(`[Worker Garage] Financial rate limiter unavailable for ${c.req.path}:`, error);
    return c.json({ success: false, error: 'RATE_LIMITER_UNAVAILABLE' }, 503);
  }

  await next();
}

// 1. Dynamic Firebase initialization with Cloudflare bindings (no process.env copying)
workerApp.use('*', async (c, next) => {
  if (c.env) {
    // Initialize Firebase Admin explicitly and dynamically with c.env bindings
    initializeFirebaseAdmin(c.env);
    configuredAllowedOrigins = c.env.ALLOWED_ORIGINS || '';

    // Propagate the PIN_LOOKUP_SALT secret binding (audit N22, Phase 1,
    // 2026-11-06) onto globalThis so pinCrypto.ts can read it without a
    // circular import on the WorkerEnv type. pinCrypto.computeLookupHash
    // resolves this lazily on first use; if unset, it falls back to the
    // legacy hardcoded salt (preserving backward compat with existing
    // pinLookupHash values in the DB). Operator migrates by running
    // `wrangler secret put PIN_LOOKUP_SALT` with a fresh `openssl rand
    // -hex 32` value, then optionally force-rotating existing PINs.
    if (typeof globalThis !== 'undefined') {
      const envSalt = (c.env as any).PIN_LOOKUP_SALT;
      if (typeof envSalt === 'string' && envSalt.length >= 16) {
        (globalThis as any).__RQ_PIN_LOOKUP_SALT__ = envSalt;
      } else if ((globalThis as any).__RQ_PIN_LOOKUP_SALT__ !== undefined) {
        // Clear stale value if the env var was removed.
        delete (globalThis as any).__RQ_PIN_LOOKUP_SALT__;
      }
    }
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
    // Audit fix (2026-11-21): the per-request console.log JSON line (method,
    // path, status, uid) was removed — it grew Cloudflare logs forever on
    // every request, logged per-request uids, and its own comment said
    // "Remove after the audit". The X-Debug-* response headers STAY: the
    // client debug recorder reads X-Debug-Server-Ms.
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

// 12. Admin Income page (lifetime total + paged paid_grant history, on demand)
registerIncomeRoutes(workerApp);

export { workerApp };

// Keep-warm heartbeat (resume-latency audit 2026-11-17): after long idle (the
// owner's tab reopened 9h later) the first API call paid ~0.9s of server time
// — full isolate boot + Firebase Admin init + Firestore REST connection setup.
// Cloudflare aggressively evicts idle isolates on the free plan (measured
// elevated first-call latency even after 15-77s gaps), so a 1-minute cron
// (wrangler.deploy.toml [triggers]) self-pings the static /api/version route
// to keep an isolate recently exercised. Best-effort by nature: cron invocations
// may run in a different PoP than user traffic and eviction is never fully
// guaranteed off — this narrows the window, it cannot close it.
export async function scheduled(_event: unknown, env: { WORKER_SELF_URL?: string; CLEANUP_DELETE_BUDGET_PER_RUN?: string }, ctx: { waitUntil: (p: Promise<unknown>) => void }, now: Date = new Date()) {
  const selfUrl = env?.WORKER_SELF_URL;
  if (!selfUrl) return;
  try {
    ctx.waitUntil(
      fetch(`${selfUrl}/api/version`, { headers: { 'x-rq-keep-warm': '1' } }).then(
        () => undefined,
        () => undefined
      )
    );
  } catch {
    // Keep-warm is best-effort; never surface cron failures.
  }
  // Growth cleanup (audit 2026-11-21): idempotency_records and deactivated
  // session_index docs were written forever. The helper self-gates to a
  // once-a-day Cairo window and bounds its page count; failures must never
  // surface from the cron. D4 (2026-11-30): the whole run shares one delete
  // budget so a backlog can never eat the production write quota — the
  // default lives in growthCleanup.ts; CLEANUP_DELETE_BUDGET_PER_RUN raises
  // it after flipping to Blaze (capacity math in docs/OPERATIONS.md).
  if (isGrowthCleanupWindow(now)) {
    try {
      const budgetRaw = Number.parseInt(env?.CLEANUP_DELETE_BUDGET_PER_RUN || '', 10);
      const opts = Number.isFinite(budgetRaw) && budgetRaw > 0 ? { deleteBudget: budgetRaw } : undefined;
      ctx.waitUntil(runGrowthCleanupOncePerDay(now, opts).catch(() => undefined));
    } catch {
      // Cleanup is best-effort; never surface cron failures.
    }
  }
  // Nightly anonymous-auth cleanup (Day 2, 2026-11-23): Firebase Auth
  // accumulates orphaned anonymous uids forever (every new device, every
  // cleared storage, every browser reinstall = 1 new uid). Defense-in-depth
  // against the Firebase console's "automatic clean-up" feature (only
  // available on Identity Platform-upgraded projects). Self-gates to a
  // different minute window (04:30–04:34 Cairo) so it never collides with
  // growthCleanup. Best-effort; failures never surface from the cron.
  if (isAnonCleanupWindow(now)) {
    try {
      ctx.waitUntil(runAnonAuthCleanupOncePerDay(now).catch(() => undefined));
    } catch {
      // Cleanup is best-effort; never surface cron failures.
    }
  }
}

export default {
  fetch: workerApp.fetch,
  scheduled
};
