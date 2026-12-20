/**
 * Garage routes entry point — one small module per concern.
 *
 * Whole-repo audit Phase 3 (owner-approved implementation plan,
 * 2026-11-19): the former monolithic server/garageRoutes.ts (782 lines)
 * is split so each command lives in its own file. Registration order
 * matches the original file exactly and no logic changed — every handler
 * body moved verbatim. The exported registerGarageRoutes(app) signature
 * is unchanged, so cloudflareWorker.ts and the garage route tests keep
 * importing './garageRoutes' with zero edits.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { registerGarageCreate } from './create';
import { registerGarageUpdate } from './update';
import { registerGarageDeletionRoutes } from './deletion';
import { registerGarageList } from './list';
import { registerGarageSubscriberReads } from './subscriberReads';
import { registerDelegateRoutes } from '../delegateRoutes';

// 10. Garage Management & System Hardening (CF8)
//
// registerGarageDetail is deliberately NOT registered here: Hono matches
// routes in registration order, and the parameterized GET /api/garages/:id
// would shadow every static GET /api/garages/<name> route registered later
// (package-sales was unreachable this way — it matched :id with
// id="package-sales"). cloudflareWorker.ts registers the detail route LAST,
// after all static garage routes.
export function registerGarageRoutes(app: WorkerApp): void {
  registerGarageCreate(app);
  registerGarageUpdate(app);
  registerGarageDeletionRoutes(app);
  registerGarageList(app);
  registerGarageSubscriberReads(app);

  // Delegate and credit-grant routes are split into focused modules.
  registerDelegateRoutes(app);
}
