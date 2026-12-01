
import { collection, doc, query, where, getDoc, getDocs, orderBy } from 'firebase/firestore';
import { db } from '../firebase';
import { Vehicle } from '../types';
import { apiFetch } from '../api/apiClient';
import { getCairoDateKey } from '../../server/projections';
import { generateIdempotencyKey } from '../types/apiContracts';

// PR E (wiring audit): the today-transactions activity-log feed and its cap
// constants are retired — the check-out route no longer writes check_out
// activity logs, and the reports view's fallback stats now come from ONE
// daily_stats doc read. (Owner decision 2026-11-30, D5: the movement diary
// those logs once duplicated is retired entirely.) The remaining
// activity_logs consumers (admin credit-grant view, daily report modal)
// keep their shared classifier in activityLogShared.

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
          staffName: vehicleData.staffName,
          // accept a caller-provided idempotency key so retries can
          // reuse the same key. If none provided, generate a fresh one (legacy).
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
  
  checkOutVehicle: async (garageId: string, vehicleId: string, _cost: number, staffName?: string, _staffId?: string, idempotencyKey?: string) => {
    try {
      const data = await apiFetch('/api/vehicles/check-out', {
        method: 'POST',
        body: {
          garageId,
          vehicleId,
          staffName,
          // accept a caller-provided idempotency key so retries can
          // reuse the same key. If none provided, generate a fresh one (legacy).
          idempotencyKey: idempotencyKey || generateIdempotencyKey('vehicle_checkout')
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
  deleteVehicle: async (garageId: string, vehicleId: string, _passedTodayYMD?: string, staffName?: string, _staffId?: string, idempotencyKey?: string) => {
    try {
      await apiFetch('/api/vehicles/delete', {
        method: 'POST',
        body: {
          garageId,
          vehicleId,
          refundAmount: 0,
          staffName,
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

  /**
   * PR2 (2026-11-23): one-shot SINGLE-READ vehicle lookup by document ID.
   * The vehicle doc ID IS the normalized plate raw (the check-in route
   * writes garages/{garageId}/vehicles/{plateRaw}), so this is exactly
   * 1 Firestore read with no query and no index.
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
    const ref = doc(db, `garages/${garageId}/vehicles/${plateNumberRaw}`);
    const snap = await getDoc(ref);
    return snap.exists() ? ({ id: snap.id, ...snap.data() } as Vehicle) : null;
  },

  /**
   * PR E (wiring audit): the daily report's FALLBACK stats source — one
   * direct read of today's daily_stats doc.
   *
   * The old fallback was an activity-log listener over up to 50 check_out
   * logs; those logs are no longer written for check-outs. The daily_stats
   * doc is the same doc the Worker summary read serves, so fallback numbers
   * match the fresh summary exactly. Returns null when today's doc does not
   * exist yet (no activity today) — the caller renders zeros. Throws on
   * real failures so the caller can keep its error handling.
   */
  getTodayStatsFallback: async (garageId: string): Promise<Record<string, any> | null> => {
    const today = getCairoDateKey(new Date());
    const snap = await getDoc(doc(db, 'garages', garageId, 'daily_stats', today));
    return snap.exists() ? (snap.data() || {}) : null;
  },

  /**
   * Fetch total revenue for the last 30 days from the precomputed
   * `daily_stats` collection. Each day has a `revenue` field written
   * by the Worker at check-out time.
   *
   * Reads 1 query (up to 30 docs) — much cheaper than querying 30 days
   * of activity logs directly (~1,500 reads). The daily_stats docs are
   * already computed and maintained server-side.
   *
   * Returns { totalRevenue, daysWithData } where daysWithData is the
   * number of days that had at least one checkout.
   */
  getMonthlyRevenue: async (garageId: string): Promise<{ totalRevenue: number; daysWithData: number }> => {
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const thirtyDaysAgoKey = getCairoDateKey(thirtyDaysAgo);

    const q = query(
      collection(db, 'garages', garageId, 'daily_stats'),
      where('dateId', '>=', thirtyDaysAgoKey),
      orderBy('dateId', 'desc'),
    );

    try {
      const snapshot = await getDocs(q);
      let totalRevenue = 0;
      let daysWithData = 0;
      snapshot.forEach((doc: any) => {
        const data = doc.data();
        const rev = Number(data.revenue || 0);
        if (rev > 0 || Number(data.count || 0) > 0) {
          daysWithData++;
        }
        totalRevenue += rev;
      });
      return { totalRevenue, daysWithData };
    } catch (error) {
      console.error('[Monthly Revenue] Failed to fetch daily_stats:', error);
      throw error;
    }
  }
};
