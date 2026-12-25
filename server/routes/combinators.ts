import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WorkerContext } from '../cloudflareWorker';
import type { ErrorLike } from '../errors';
import { ValidationError } from '../validation';
import { mapDomainErrorToStatus } from './helpers';
/**
 * Shared route combinators — reduce boilerplate across route handlers.
 *
 * withErrorHandler replaces per-route try/catch blocks with consistent
 * error formatting, and catches the ADMIN_SDK_NOT_INITIALIZED throw
 * from the adminDb/adminAuth Proxy on first property access.
 */

/**
 * Wraps a route handler with try/catch + consistent error formatting.
 *
 * Before C3, every route handler had this boilerplate:
 *   try {
 *     // ... handler logic ...
 *     return c.json({ success: true });
 *   } catch (err: unknown) {
 *     console.error('[Worker X] Error:', err);
 *     const status = err?.statusCode || 500;
 *     return c.json({ success: false, error: err?.message || 'SERVER_ERROR' }, status);
 *   }
 *
 * Now:
 *   app.post('/api/...', requireWorkerAuth, withErrorHandler(async (c) => {
 *     // ... handler logic ...
 *     return c.json({ success: true });
 *   }, 'Garage'));
 *
 * The label is used in console.error for debugging (e.g. 'Garage', 'Vehicle').
 *
 * Special cases handled:
 *   - RATE_CHANGE_COOLDOWN_ACTIVE (Phase 0/N3) → 409 with structured details
 *   - ValidationError → uses err.statusCode (defaults to 400)
 *   - ADMIN_SDK_NOT_INITIALIZED → 500 (thrown by the Proxy, not by a guard)
 */
export function withErrorHandler<T>(
  handler: (c: WorkerContext) => Promise<T>,
  label: string,
): (c: WorkerContext) => Promise<T | Response> {
  return async (c: WorkerContext) => {
    try {
      return await handler(c);
    } catch (err: unknown) {
      console.error(`[Worker ${label}] Error:`, err);

      if ((err as ErrorLike | null | undefined)?.message === 'RATE_CHANGE_COOLDOWN_ACTIVE') {
        return c.json({
          success: false,
          error: 'RATE_CHANGE_COOLDOWN_ACTIVE',
          daysRemaining: (err as ErrorLike).daysRemaining,
          nextAllowedDate: (err as ErrorLike).nextAllowedDate,
        }, 409);
      }

      // A4 (2026-11-30): shared deletion-fence error → 409, matching the
      // mapDomainErrorToStatus mapping used by the non-combinator routes.
      if ((err as ErrorLike | null | undefined)?.message === 'GARAGE_DELETION_IN_PROGRESS') {
        return c.json({ success: false, error: 'GARAGE_DELETION_IN_PROGRESS' }, 409);
      }

      if (err instanceof ValidationError) {
        const { statusCode, code, message } = mapDomainErrorToStatus(err);
        return c.json({ success: false, code, error: message, statusCode }, statusCode);
      }

      const status = (err as ErrorLike | null | undefined)?.statusCode && Number.isFinite((err as ErrorLike).statusCode) ? ((err as ErrorLike).statusCode as ContentfulStatusCode) : 500;
      return c.json({ success: false, error: (err as ErrorLike | null | undefined)?.message || 'SERVER_ERROR' }, status);
    }
  };
}

/**
 * Audit P2-1 (owner-approved plan 2026-11-19): the standalone admin
 * authorization gate was copy-pasted across route files in three response
 * shapes. withAdmin extracts the check itself; the 403 body stays
 * configurable so every route keeps its byte-identical contract.
 *
 * NOT for routes whose authorization is more than "admin only": combined
 * checks (uid match OR admin, garage-scope OR admin, feature+role) encode
 * different decisions and must stay explicit at their site.
 *
 * Usage:
 *   app.post('/api/x', requireWorkerAuth, withAdmin(async (c) => { ... }));
 *   app.post('/api/y', requireWorkerAuth,
 *     withErrorHandler(withAdmin(async (c) => { ... }), 'Label'));
 */
export interface AdminGuardOptions {
  /** Value returned in the `error` field on denial. Default 'FORBIDDEN: Admin role required'. */
  error?: string;
  /** The garageDeletionRoutes 403 body also carries `code` and `statusCode` fields. */
  withCodeAndStatus?: boolean;
}

export function withAdmin<T>(
  handler: (c: WorkerContext) => Promise<T>,
  options: AdminGuardOptions = {},
): (c: WorkerContext) => Promise<T | Response> {
  const error = options.error ?? 'FORBIDDEN: Admin role required';
  return async (c: WorkerContext) => {
    if (c.get('user')?.role !== 'admin') {
      return options.withCodeAndStatus
        ? c.json({ success: false, code: 'FORBIDDEN', error, statusCode: 403 }, 403)
        : c.json({ success: false, error }, 403);
    }
    return handler(c);
  };
}
