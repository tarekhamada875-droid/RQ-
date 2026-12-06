
import { Vehicle } from '../types';
import { apiFetch } from '../api/apiClient';
import { generateIdempotencyKey } from '../types/apiContracts';

export const vehicleService = {
  checkInVehicle: async (garageId: string, vehicleData: any, idempotencyKey?: string) => {
    try {
      const data = await apiFetch('/api/vehicles/check-in', {
        method: 'POST',
        body: {
          garageId,
          plateNumber: vehicleData.plateNumber,
          plateRaw: vehicleData.plateNumberRaw || vehicleData.id,
          type: vehicleData.type,
          isSubscriber: vehicleData.isSubscriber,
          // accept a caller-provided idempotency key so retries can
          // reuse the same key. If none provided, generate a fresh one.
          idempotencyKey: idempotencyKey || generateIdempotencyKey('vehicle_checkin')
        }
      });
      return { success: true, data: data.data };
    } catch (err: any) {
      // 409-learn (owner DevTools find 2026-12-01): the Worker's
      // ALREADY_INSIDE conflict body carries the existing vehicle —
      // preserve the parsed envelope so the caller's instant-lookup
      // echo can learn the car is inside and flip the red checkout
      // button instead of dead-ending on a toast.
      return { success: false, error: err.message, envelope: err.envelope };
    }
  },
  
  checkOutVehicle: async (garageId: string, vehicleId: string, idempotencyKey?: string, priceOverride?: number) => {
    try {
      const data = await apiFetch('/api/vehicles/check-out', {
        method: 'POST',
        body: {
          garageId,
          vehicleId,
          // accept a caller-provided idempotency key so retries can
          // reuse the same key. If none provided, generate a fresh one.
          idempotencyKey: idempotencyKey || generateIdempotencyKey('vehicle_checkout'),
          // Manual price override (owner decision 2026-12-05): discount-only,
          // validated server-side against the computed cost; undefined means
          // "charge the computed price".
          ...(priceOverride !== undefined ? { priceOverride } : {})
        }
      });
      return {
        success: true,
        cost: data.data?.cost,
        carsInside: data.data?.carsInside,
        totalVehiclesOut: data.data?.totalVehiclesOut,
        todayRevenue: data.data?.todayRevenue,
        totalRevenue: data.data?.totalRevenue,
        todayCount: data.data?.todayCount,
        lastTransactionDate: data.data?.lastTransactionDate
      };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  },
  
  // PR D: the caller (useVehicleOperations) owns the retry-stable intent key;
  // a key generated here would change on every attempt and defeat the
  // server-side dedup for ambiguous network retries. Falls back to a fresh
  // key when a caller invokes this directly without one.
  deleteVehicle: async (garageId: string, vehicleId: string, idempotencyKey?: string) => {
    try {
      await apiFetch('/api/vehicles/delete', {
        method: 'POST',
        body: {
          garageId,
          vehicleId,
          refundAmount: 0,
          idempotencyKey: idempotencyKey || generateIdempotencyKey('vehicle_delete')
        }
      });
      return true;
    } catch (err: any) {
      if (err.message === 'reached_daily_deletion_limit') {
        throw new Error('reached_daily_deletion_limit', { cause: err });
      }
      throw err;
    }
  },

  // Entry-type correction (parked item #2, owner "go do all what is
  // parked", 2026-12-06): switch an inside car's tariff type while the
  // Worker PRESERVES the original entryTime. Same intent-key contract as
  // delete — the caller owns the retry-stable key.
  changeVehicleType: async (garageId: string, vehicleId: string, type: 'hourly' | 'overnight', idempotencyKey?: string) => {
    await apiFetch('/api/vehicles/change-type', {
      method: 'POST',
      body: {
        garageId,
        vehicleId,
        type,
        idempotencyKey: idempotencyKey || generateIdempotencyKey('vehicle_type_change')
      }
    });
    return true;
  },

  /**
   * PR2 (2026-11-23): one-shot SINGLE-READ vehicle lookup by document ID.
   * The vehicle doc ID IS the normalized plate raw (the check-in route
   * writes garages/{garageId}/vehicles/{plateRaw}), so this is exactly
   * 1 Firestore read with no query and no index — now served through the
   * Worker (BFF): GET /api/vehicles/by-plate.
   *
   * Replaces the always-on subscribeToActiveVehicles stream: the
   * RegistrationCard calls this (debounced) when a valid plate is typed to
   * decide between the red "إصدار فاتورة خروج" button (status === 'inside')
   * and the ساعة/مبيت buttons (no doc or status === 'outside').
   *
   * Returns the raw doc regardless of status — the caller filters.
   * Returns null when the plate has never been registered in this garage.
   */
  getVehicleDocOnce: async (garageId: string, plateNumberRaw: string): Promise<Vehicle | null> => {
    const params = new URLSearchParams({ garageId, plate: plateNumberRaw });
    const data = await apiFetch<{ success: boolean; vehicle: Vehicle | null }>(`/api/vehicles/by-plate?${params.toString()}`);
    return data.vehicle ?? null;
  },

  /**
   * The daily report's FALLBACK stats source — today's daily_stats doc via
   * the Worker (BFF): GET /api/garages/:id/reports/today-stats, the same doc
   * the Worker summary read serves, so fallback numbers match the fresh
   * summary exactly. Returns null when today's doc does not exist yet (no
   * activity today) — the caller renders zeros. Throws on real failures so
   * the caller can keep its error handling.
   */
  getTodayStatsFallback: async (garageId: string): Promise<Record<string, any> | null> => {
    const data = await apiFetch<{ success: boolean; data: { stats: Record<string, any> | null } }>(`/api/garages/${encodeURIComponent(garageId)}/reports/today-stats`);
    return data.data?.stats ?? null;
  },

  /**
   * Fetch total revenue for the last 30 days from the precomputed
   * `daily_stats` collection, through the Worker (BFF):
   * GET /api/garages/:id/reports/monthly-revenue. Each day has a `revenue`
   * field written by the Worker at check-out time.
   *
   * Reads 1 query (up to 30 docs) — much cheaper than querying 30 days
   * of activity logs directly (~1,500 reads). The daily_stats docs are
   * already computed and maintained server-side.
   *
   * Returns { totalRevenue, daysWithData } where daysWithData is the
   * number of days that had at least one checkout.
   */
  getMonthlyRevenue: async (garageId: string): Promise<{ totalRevenue: number; daysWithData: number }> => {
    const data = await apiFetch<{ success: boolean; data: { totalRevenue: number; daysWithData: number } }>(`/api/garages/${encodeURIComponent(garageId)}/reports/monthly-revenue`);
    return { totalRevenue: data.data?.totalRevenue ?? 0, daysWithData: data.data?.daysWithData ?? 0 };
  }
};
