/**
 * Local-first Phase 1 parity: the client cost preview (src/utils/cost.ts)
 * is a thin wrapper over the ONE canonical implementation in
 * shared/domain/vehicleCost.ts. These tests pin the wrapper to the shared
 * rule so the two can never drift apart again.
 */
import { describe, expect, it } from 'vitest';
import { calculateVehicleCost } from '../../shared/domain/vehicleCost';
import { calculateCost } from './cost';

const baseGarage = { hourlyRate: 20, overnightRate: 100 };
const entry = new Date('2026-08-01T10:00:00Z');

describe('calculateCost wrapper vs shared calculateVehicleCost', () => {
  it('answers identically for the same inputs (hourly, overnight, grace, subscriber, clamp)', () => {
    const cases: Array<{ vehicle: any; garage: any; now: Date }> = [
      { vehicle: { entryTime: entry, type: 'hourly' }, garage: baseGarage, now: new Date('2026-08-01T10:04:00Z') },
      { vehicle: { entryTime: entry, type: 'hourly' }, garage: baseGarage, now: new Date('2026-08-01T15:00:00Z') },
      { vehicle: { entryTime: entry, type: 'hourly' }, garage: baseGarage, now: new Date('2026-08-03T11:00:00Z') },
      { vehicle: { entryTime: entry, type: 'overnight' }, garage: baseGarage, now: new Date('2026-08-03T11:00:00Z') },
      { vehicle: { entryTime: entry, type: 'hourly', isSubscriber: true }, garage: baseGarage, now: new Date('2026-08-04T10:00:00Z') },
      { vehicle: { entryTime: null, type: 'hourly' }, garage: baseGarage, now: new Date('2026-08-04T10:00:00Z') },
      { vehicle: { entryTime: entry, type: 'hourly' }, garage: { hourlyRate: 200, overnightRate: 100 }, now: new Date('2026-08-05T10:00:00Z') }
    ];
    for (const { vehicle, garage, now } of cases) {
      expect(calculateCost(vehicle, garage, now)).toBe(calculateVehicleCost(vehicle, garage, now.getTime()));
    }
  });

  it('clamps the total at the shared MAX_STAY_COST_EGP ceiling', () => {
    const cost = calculateCost({ entryTime: entry, type: 'hourly' }, { hourlyRate: 9999 }, new Date('2026-08-02T10:00:00Z'));
    expect(cost).toBe(999);
  });
});
