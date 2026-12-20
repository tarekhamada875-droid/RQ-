import { calculateVehicleCost, MAX_STAY_COST_EGP } from '../../shared/domain/vehicleCost';

/**
 * Client-side vehicle cost preview.
 *
 * Thin wrapper over the ONE canonical implementation in
 * shared/domain/vehicleCost.ts (local-first Phase 1) — the server door and
 * this preview can no longer drift apart. The MAX_STAY_COST_EGP (999)
 * ceiling comes from the same shared module (owner directive 2026-11-19).
 */

export { MAX_STAY_COST_EGP };

export const calculateCost = (
  vehicle: Parameters<typeof calculateVehicleCost>[0],
  garage: Parameters<typeof calculateVehicleCost>[1],
  referenceNow?: Date
): number => {
  if (!vehicle || !garage) return 0;
  return calculateVehicleCost(vehicle, garage, referenceNow ? referenceNow.getTime() : Date.now());
};
