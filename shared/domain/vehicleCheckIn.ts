export type VehicleCheckInError =
  | 'GARAGE_NOT_FOUND'
  | 'GARAGE_DELETION_IN_PROGRESS'
  | 'GARAGE_CHECK_IN_LOCKED'
  | 'VEHICLE_ALREADY_INSIDE';

export type VehicleCheckInResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: VehicleCheckInError };

export interface VehicleCheckInGarageState {
  readonly exists: boolean;
  readonly isDeleting: boolean;
  readonly isLocked: boolean;
  readonly isSuspended: boolean;
}

export interface VehicleCheckInVehicleState {
  readonly exists: boolean;
  readonly status?: string;
}

export function decideVehicleCheckIn(
  garage: VehicleCheckInGarageState,
  vehicle: VehicleCheckInVehicleState,
): VehicleCheckInResult {
  if (!garage.exists) return { ok: false, error: 'GARAGE_NOT_FOUND' };
  if (garage.isDeleting) return { ok: false, error: 'GARAGE_DELETION_IN_PROGRESS' };
  if (garage.isLocked || garage.isSuspended) return { ok: false, error: 'GARAGE_CHECK_IN_LOCKED' };
  // Existing records must explicitly be outside before another entry is accepted.
  // Missing or unexpected statuses are ambiguous and must not trigger another entry.
  if (vehicle.exists && vehicle.status !== 'outside') {
    return { ok: false, error: 'VEHICLE_ALREADY_INSIDE' };
  }
  return { ok: true };
}
