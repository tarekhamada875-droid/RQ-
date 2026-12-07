import { parseMoneyAmount } from '../money';

export type VehicleCheckOutError =
  | 'GARAGE_NOT_FOUND'
  | 'GARAGE_DELETION_IN_PROGRESS'
  | 'VEHICLE_NOT_FOUND'
  | 'VEHICLE_ALREADY_OUTSIDE'
  | 'INVALID_MONEY_AMOUNT';

export type VehicleCheckOutResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: VehicleCheckOutError };

export interface VehicleCheckOutGarageState {
  readonly exists: boolean;
  readonly isDeleting?: boolean;
  readonly lastTransactionDate?: string;
}

export interface VehicleCheckOutVehicleState {
  readonly exists: boolean;
  readonly status?: string;
}

export interface VehicleCheckOutCommand {
  readonly today: string;
  readonly cost: number;
}

export interface VehicleCheckOutDecision {
  readonly cost: number;
  readonly isNewDay: boolean;
}

export function decideVehicleCheckOut(
  command: VehicleCheckOutCommand,
  garage: VehicleCheckOutGarageState,
  vehicle: VehicleCheckOutVehicleState,
): VehicleCheckOutResult<VehicleCheckOutDecision> {
  if (!garage.exists) return { ok: false, error: 'GARAGE_NOT_FOUND' };
  // A4 (2026-11-30): same deletion-state rule as decideVehicleCheckIn — a
  // check-out during an in-progress deletion would write the vehicle doc,
  // daily_stats, events and the maintained summaries AFTER the cleanup job
  // has already swept them, recreating orphans.
  if (garage.isDeleting) return { ok: false, error: 'GARAGE_DELETION_IN_PROGRESS' };
  if (!vehicle.exists) return { ok: false, error: 'VEHICLE_NOT_FOUND' };
  // Only a known active vehicle may exit. Missing or corrupt statuses must not
  // create revenue, exit counts, or reporting events.
  if (vehicle.status !== 'inside') return { ok: false, error: 'VEHICLE_ALREADY_OUTSIDE' };
  const cost = parseMoneyAmount(command.cost);
  if (cost === null) return { ok: false, error: 'INVALID_MONEY_AMOUNT' };
  return {
    ok: true,
    value: {
      cost,
      isNewDay: garage.lastTransactionDate !== command.today,
    },
  };
}

// Owner decision 2026-12-05 ("go do all what is parked"): the checkout
// request may carry a manual price override — a DISCOUNT-ONLY amount the
// garage account substitutes for the computed cost (the everyday case:
// the worker gives a customer a break). Rules enforced here, not in the UI:
//   - must be a finite number, 0 <= override <= computed cost;
//   - subscribers are untouchable (their computed cost is 0, so any
//     override fails the <= bound automatically);
//   - the grace window still wins: computed cost 0 admits only override 0;
//   - every override writes an activity_logs entry (30-day TTL) naming the
//     actor, the computed cost, and the charged cost — the visit doc itself
//     is deleted by D5, so this log entry is the only durable audit trail.
// Moved here from server/vehicleRoutes/checkOut.ts (Phase 3 PR 8) so both
// backends share one implementation.
export function resolveManualPriceOverride(rawOverride: unknown, computedCost: number): number | null {
  if (rawOverride === undefined || rawOverride === null) return null;
  const override = Number(rawOverride);
  if (!Number.isFinite(override) || override < 0 || override > computedCost) {
    const err: any = new Error('PRICE_OVERRIDE_INVALID');
    err.statusCode = 400;
    throw err;
  }
  return Math.round(override * 100) / 100;
}
