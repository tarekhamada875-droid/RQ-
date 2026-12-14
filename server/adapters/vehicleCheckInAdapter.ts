import type { VehicleCheckInGarageState, VehicleCheckInVehicleState } from '../../shared/domain/vehicleCheckIn';

export type LegacyVehicleRecord = Readonly<Record<string, unknown>>;

export function garageDocumentToCheckInState(
  document: LegacyVehicleRecord | null,
  isSubscriberAuthoritative: boolean,
): VehicleCheckInGarageState {
  if (!document) {
    return {
      exists: false,
      isDeleting: false,
      isLocked: false,
      isSuspended: false,
      isSubscriberAuthoritative,
    };
  }
  return {
    exists: true,
    isDeleting: document.isDeleting === true,
    isLocked: document.isLocked === true,
    isSuspended: document.isSuspended === true,
    isSubscriberAuthoritative,
    ...(typeof document.lastTransactionDate === 'string' ? { lastTransactionDate: document.lastTransactionDate } : {}),
  };
}

export function vehicleDocumentToCheckInState(document: LegacyVehicleRecord | null): VehicleCheckInVehicleState {
  if (!document) return { exists: false };
  return {
    exists: true,
    ...(typeof document.status === 'string' ? { status: document.status } : {}),
  };
}
