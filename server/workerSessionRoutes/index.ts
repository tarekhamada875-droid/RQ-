/**
 * Session route handlers — /api/auth/* and /api/admin/update-pin endpoints.
 *
 * Split from the original single workerSessionRoutes.ts (F1, pure moves,
 * zero logic edits). One module per route cluster:
 *   - pinAuth.ts          POST /api/auth/verify-pin — PIN login + session claim
 *   - adminPin.ts         POST verify-admin-pin / check-pin-availability,
 *                         POST /api/admin/update-pin, POST claim-admin-session
 *   - sessionLifecycle.ts validate-or-refresh, release, release-admin,
 *                         invalidate-all-sessions (+ the surviving-device helper)
 *   - deviceSessions.ts   GET /api/auth/sessions, DELETE /api/auth/sessions/:key
 *   - deviceBootstrap.ts  POST /api/auth/device-session — pre-login device
 *                         credential (Worker-issued session token, PR 2)
 * Infrastructure (requireWorkerAuth, session index helpers) lives in
 * sessionInfrastructure.ts; this directory only registers route handlers.
 */
import type { WorkerApp } from '../cloudflareWorker';

import { registerPinAuthRoutes } from './pinAuth';
import { registerAdminPinRoutes } from './adminPin';
import { registerSessionLifecycleRoutes } from './sessionLifecycle';
import { registerDeviceSessionRoutes } from './deviceSessions';
import { registerDeviceBootstrapRoutes } from './deviceBootstrap';

export function registerSessionRoutes(workerApp: WorkerApp): void {
  registerPinAuthRoutes(workerApp);
  registerAdminPinRoutes(workerApp);
  registerSessionLifecycleRoutes(workerApp);
  registerDeviceSessionRoutes(workerApp);
  registerDeviceBootstrapRoutes(workerApp);
}
