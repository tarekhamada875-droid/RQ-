import type { WorkerApp } from './cloudflareWorker';
import { getSessionTokenSecret, verifySessionToken } from './sessionTokens';

/**
 * Foundation routes: /api/health, /api/version.
 * Plus CF2 Runtime Compatibility Spike Endpoints (Pre-production only,
 * disabled in production via authorizeSpikeEndpoint).
 *
 * Extracted from cloudflareWorker.ts to keep that file focused on
 * middleware + route registration wiring.
 *
 * Firebase erasure PR 2 (2026-12-08): the Firestore spike endpoints
 * (/api/test-firestore-read, /api/test-firestore-write) were deleted —
 * they tested Firestore connectivity, which is being erased. The health
 * check no longer reports adminSdk status (Firebase Admin SDK is gone).
 */

const SPIKE_DIAGNOSTIC_HEADER = 'x-rq-diagnostic-token';
const SPIKE_MIN_DIAGNOSTIC_TOKEN_LENGTH = 32;

function constantTimeStringEquals(actual: string, expected: string): boolean {
  let difference = actual.length ^ expected.length;
  const length = Math.max(actual.length, expected.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (actual.charCodeAt(index) || 0) ^ (expected.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function authorizeSpikeEndpoint(c: any): Response | null {
  const environment = String(c.env?.ENVIRONMENT ?? '').trim().toLowerCase();
  if (environment === 'production') {
    return c.json({ success: false, error: 'SPIKE_ENDPOINT_DISABLED_IN_PRODUCTION' }, 403);
  }

  const allowedEnvironments = String(c.env?.SPIKE_ENVIRONMENT_ALLOWLIST ?? '')
    .split(',')
    .map((value: string) => value.trim().toLowerCase())
    .filter(Boolean);
  const expectedToken = String(c.env?.SPIKE_DIAGNOSTIC_TOKEN ?? '');
  if (!environment || !allowedEnvironments.includes(environment) || expectedToken.length < SPIKE_MIN_DIAGNOSTIC_TOKEN_LENGTH) {
    return c.json({ success: false, error: 'SPIKE_ENDPOINT_DISABLED' }, 403);
  }

  const suppliedToken = String(c.req.header(SPIKE_DIAGNOSTIC_HEADER) ?? '').trim();
  if (!suppliedToken) {
    return c.json({ success: false, error: 'DIAGNOSTIC_CREDENTIAL_REQUIRED' }, 401);
  }
  if (!constantTimeStringEquals(suppliedToken, expectedToken)) {
    return c.json({ success: false, error: 'DIAGNOSTIC_CREDENTIAL_INVALID' }, 403);
  }

  return null;
}

export function registerFoundationRoutes(workerApp: WorkerApp): void {
  // Foundation Routes
  workerApp.get('/api/health', (c) => {
    // Firebase erasure PR 2 (2026-12-08): the adminSdk health check is gone —
    // the Firebase Admin SDK is being erased. The health endpoint now reports
    // a simple 'ok' status. A D1 connectivity check could be added here if
    // needed, but the rate-limiter and every route already fail-open/loud on
    // D1 errors, so a passive health check adds little value.
    return c.json({
      status: 'ok',
      runtime: 'cloudflare-worker',
      timestamp: new Date().toISOString(),
      environment: c.env?.ENVIRONMENT || 'production',
      version: c.env?.WORKER_VERSION || process.env.WORKER_VERSION || '1.0.0',
      commitSha: c.env?.WORKER_COMMIT_SHA || process.env.WORKER_COMMIT_SHA || 'unknown'
    });
  });

  workerApp.get('/api/version', (c) => {
    return c.json({
      version: c.env?.WORKER_VERSION || process.env.WORKER_VERSION || '1.0.0',
      commitSha: c.env?.WORKER_COMMIT_SHA || process.env.WORKER_COMMIT_SHA || 'unknown',
      environment: c.env?.ENVIRONMENT || 'production',
      runtime: 'cloudflare-worker',
      status: 'operational',
      timestamp: new Date().toISOString()
    });
  });

  // CF2 Runtime Compatibility Spike Endpoint: session token verification
  // (Pre-production only, disabled in production). The Firestore spike
  // endpoints (/api/test-firestore-read, /api/test-firestore-write) were
  // deleted in the Firebase erasure — they tested Firestore connectivity.
  workerApp.post('/api/test-auth-verify', async (c) => {
    const authorizationFailure = authorizeSpikeEndpoint(c);
    if (authorizationFailure) return authorizationFailure;

    const authHeader = c.req.header('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return c.json({ success: false, error: 'TOKEN_REQUIRED' }, 401);
    }

    const tokenSecret = getSessionTokenSecret(c.env);
    if (!tokenSecret) {
      return c.json({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' }, 503);
    }

    try {
      const decoded = await verifySessionToken(token, tokenSecret);
      if (!decoded) {
        throw new Error('Session token verification failed');
      }
      return c.json({
        success: true,
        uid: decoded.uid,
        role: decoded.role,
        deviceId: decoded.deviceId,
        runtime: 'cloudflare-worker',
        timestamp: new Date().toISOString()
      });
    } catch (err: any) {
      return c.json({
        success: false,
        error: 'AUTH_VERIFICATION_FAILED',
        message: err?.message || 'Token verification error'
      }, 401);
    }
  });
}
