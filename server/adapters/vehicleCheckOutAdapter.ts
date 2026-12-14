import type { VehicleCheckOutGarageState, VehicleCheckOutVehicleState } from '../../shared/domain/vehicleCheckOut';

export type LegacyCheckOutRecord = Readonly<Record<string, unknown>>;

export function garageDocumentToCheckOutState(document: LegacyCheckOutRecord | null): VehicleCheckOutGarageState {
  if (!document) return { exists: false };
  return {
    exists: true,
    // A4 (2026-11-30): the deletion-state flag rides along so
    // decideVehicleCheckOut can refuse exits while a deletion is in
    // progress — mirroring garageDocumentToCheckInState.
    ...(document.isDeleting === true ? { isDeleting: true } : {}),
    ...(typeof document.lastTransactionDate === 'string' ? { lastTransactionDate: document.lastTransactionDate } : {}),
  };
}

export function vehicleDocumentToCheckOutState(document: LegacyCheckOutRecord | null): VehicleCheckOutVehicleState {
  if (!document) return { exists: false };
  return {
    exists: true,
    ...(typeof document.status === 'string' ? { status: document.status } : {}),
  };
}
