import { calculateVehicleCost, MAX_STAY_COST_EGP } from '../../shared/domain/vehicleCost';

/**
 * Client-side vehicle cost preview.
 *
 * Thin wrapper over the single canonical implementation in
 * shared/domain/vehicleCost.ts, so this preview cannot drift from it.
 * The MAX_STAY_COST_EGP (999) ceiling comes from the same shared module.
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
