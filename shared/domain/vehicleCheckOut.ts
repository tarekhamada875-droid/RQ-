import { parseMoneyAmount } from '../../shared/money';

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
