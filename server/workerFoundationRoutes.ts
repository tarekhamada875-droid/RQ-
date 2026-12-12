import type { WorkerApp } from './cloudflareWorker';

/**
 * Foundation routes: /api/health, /api/version.
 *
 * Extracted from cloudflareWorker.ts to keep that file focused on
 * middleware + route registration wiring.
 *
 * Firebase erasure PR 2 (2026-12-08): the Firestore spike endpoints
 * (/api/test-firestore-read, /api/test-firestore-write) were deleted —
 * they tested Firestore connectivity, which is being erased. The health
 * check no longer reports adminSdk status (Firebase Admin SDK is gone).
 *
 * PR J (2026-12-12, final pre-freeze cleanup): the last spike endpoint
 * (/api/test-auth-verify) and its authorizeSpikeEndpoint helper were
 * deleted — the spike was a CF2 runtime compatibility test from the
 * migration era, and the production gate now proves login works via the
 * post-deploy login smoke (PR G).
 */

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
}
