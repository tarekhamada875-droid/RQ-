/**
 * Credit grant & garage maintenance route handlers.
 *
 * Split from the original single creditGrantRoutes.ts (F1, pure moves,
 * zero logic edits). One module per route cluster:
 *   - peoplePin.ts     POST /api/people/update-pin (garage/delegate PIN change)
 *   - creditWrites.ts  POST credit-grants + credit-corrections (money transactions)
 *   - creditReads.ts   POST credit-rate + GET credit-ledger (per-garage pricing & history)
 *   - recalculate.ts   POST /api/garages/recalculate-cars-inside (A3 healer)
 */
import type { WorkerApp } from '../cloudflareWorker';

import { registerPeoplePinRoutes } from './peoplePin';
import { registerCreditWriteRoutes } from './creditWrites';
import { registerCreditReadRoutes } from './creditReads';
import { registerRecalculateRoutes } from './recalculate';

export function registerCreditGrantRoutes(app: WorkerApp): void {
  registerPeoplePinRoutes(app);
  registerCreditWriteRoutes(app);
  registerCreditReadRoutes(app);
  registerRecalculateRoutes(app);
}
