import type { WorkerContext } from './cloudflareWorker';
import { consumeFinancialRateLimit } from './db/repos/rateLimits';

function rateLimiterUnavailable(c: WorkerContext) {
  const correlationId = c.get('correlationId');
  return c.json({
    success: false,
    error: 'RATE_LIMITER_UNAVAILABLE',
    code: 'RATE_LIMITER_UNAVAILABLE',
    statusCode: 503,
    timestamp: new Date().toISOString(),
    ...(correlationId ? { correlationId } : {})
  }, 503);
}

export async function enforceWorkerFinancialRateLimit(c: WorkerContext, next: () => Promise<void>) {
  const user = c.get('user');
  const environment = String(c.env?.ENVIRONMENT || 'production').trim() || 'production';
  const actorKey = user?.uid || c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
  const key = environment === 'production' ? actorKey : `${environment}:${actorKey}`;
  const d1 = c.env?.DB ?? null;

  if (!d1) return rateLimiterUnavailable(c);

  try {
    const allowed = await consumeFinancialRateLimit(d1, key, Date.now());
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
    console.error(`[Worker Garage] Financial rate limiter D1 error for ${c.req.path}:`, error);
    return rateLimiterUnavailable(c);
  }

  await next();
}
