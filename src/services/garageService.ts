import { handleServiceError, OperationType } from '../utils/serviceErrors';
import { apiFetch, ApiError } from '../api/apiClient';
import type { Garage } from '../types';
import { validateGarageCreation } from '../domain/garage/validation';
import { listenerTracker } from '../utils/listenerTracker';
import { getCairoDateKey } from '../../server/projections';

export interface GaragePackageSale {
  id: string;
  garageId: string;
  packageName: string;
  days: number;
  priceEgp: number;
  createdAt: number;
}

export interface GarageDashboardSummary {
  activeVehicleCount: number;  entriesToday: number;
  exitsToday: number;
  grossRevenue: number;
  refundTotal: number;
  netRevenue: number;
  projectionVersion: number;
  dateId?: string;
  rebuiltAt?: string;
  report?: {
    totalExited: number;
    hourlyExited: number;
    overnightExited: number;
    grossRevenue: number;
  };
}

type GaragePageCursor = string;

interface GaragePage {
  garages: Garage[];
  lastDoc: GaragePageCursor | null;
  hasMore: boolean;
}

export function isFreshGarageDashboardSummary(summary: GarageDashboardSummary | null | undefined, now = Date.now(), maxAgeMs = 5 * 60 * 1000): summary is GarageDashboardSummary {
  if (!summary?.dateId || !summary.rebuiltAt) return false;
  const today = getCairoDateKey(new Date(now));
  const rebuiltAt = Date.parse(summary.rebuiltAt);
  return summary.dateId === today && Number.isFinite(rebuiltAt) && now - rebuiltAt >= 0 && now - rebuiltAt <= maxAgeMs;
}

type WorkerGaragePage = { garages: Garage[]; hasMore: boolean; nextCursor: string | null };

export const garageService = {
  getDashboardSummary: async (garageId: string): Promise<GarageDashboardSummary> => {
    const response = await apiFetch<{ data: { summary: GarageDashboardSummary } }>(`/api/garages/${encodeURIComponent(garageId)}/dashboard-summary`);
    return response.data.summary;
  },

  // The garage's own package purchase history ("تاريخ الشحن" page). The
  // server derives the garage from the session — a garage can never read
  // another garage's sales.
  getMyPackageSales: async (before?: number | null): Promise<{ sales: GaragePackageSale[]; hasMore: boolean; nextCursor: string | null }> => {
    const params = new URLSearchParams({ limit: '50' });
    if (before) params.set('before', String(before));
    const response = await apiFetch<{ success: boolean; sales: GaragePackageSale[]; hasMore: boolean; nextCursor: string | null }>(`/api/garages/package-sales?${params.toString()}`);
    return { sales: response.sales ?? [], hasMore: response.hasMore ?? false, nextCursor: response.nextCursor ?? null };
  },

  getAdminGaragesPage: async (pageSize = 50, lastDocRef: GaragePageCursor | null = null): Promise<GaragePage> => {
    try {
      const params = new URLSearchParams({ limit: String(pageSize) });
      if (lastDocRef) params.set('cursor', lastDocRef);
      // PERF (owner debug audit 2026-11-17, finding F7): the reset (first-page)
      // fetch is the one repeated on every admin re-entry; a 60s SWR cache
      // serves it instantly while a background revalidation refreshes it.
      // Load-more pages always hit the network. Mutations clear the cache via
      // apiClient, so post-edit refreshes stay fresh.
      const page = await apiFetch<WorkerGaragePage>(`/api/garages?${params.toString()}`, lastDocRef ? {} : { cacheTtlMs: 60_000 });
      return { garages: page.garages, lastDoc: page.nextCursor, hasMore: page.hasMore };
    } catch (error) {
      console.warn('Failed to load admin garage page:', error);
      handleServiceError(error, OperationType.LIST, 'garages/admin-page');
      throw error;
    }
  },

  // Phase 3 (owner connected-audit plan): server-side admin search. The
  // Worker runs nameKey + phone prefix range queries so results cover ALL
  // garages, not just the pages the client happens to have loaded.
  searchAdminGarages: async (query: string): Promise<Garage[]> => {
    const params = new URLSearchParams({ limit: '50', q: query.trim() });
    const page = await apiFetch<WorkerGaragePage>(`/api/garages?${params.toString()}`);
    return page.garages ?? [];
  },

  // BFF refresh (Phase 5): the current-garage doc is polled from the Worker
  // (GET /api/garages/:id) instead of a live Firestore onSnapshot. Same
  // callback contract as before, with metadata always reporting a fresh
  // fetch (fromCache: false, hasPendingWrites: false — nothing is written
  // through this path). Null is still delivered when the Worker answers
  // 404 so the feed's account-deletion/eviction detection keeps working;
  // detection latency is bounded by the poll cadence instead of snapshot
  // push. Polling cadence follows the rule recorded on the
  // delegate dashboard ("30s polls → piggyback or 90s"): 90s interval,
  // 60s minimum gap, only while the tab is visible, and slow polls never
  // overlap — mirroring useGarageSync/delegateDashboard's refresh pattern.
  subscribeToGarage: (
    garageId: string,
    callback: (garage: Garage | null, metadata?: { fromCache: boolean; hasPendingWrites: boolean }) => void
  ) => {
    const trackerUnsub = listenerTracker.register(`garages/${garageId}`);
    let cancelled = false;
    let requestInFlight = false;
    let lastLoadAt = 0;

    const deliver = (garage: Garage | null) => {
      if (!cancelled) callback(garage, { fromCache: false, hasPendingWrites: false });
    };

    const loadOnce = async () => {
      if (requestInFlight) return;
      requestInFlight = true;
      lastLoadAt = Date.now();
      try {
        const data = await apiFetch<{ success: boolean; garage: Garage }>(`/api/garages/${encodeURIComponent(garageId)}`);
        deliver((data.garage as Garage) ?? null);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          deliver(null);
        } else if (!cancelled) {
          // Polls are best-effort refreshes — a transient failure must not
          // toast on every tick; the feed's initial-sync timeout and the
          // next poll recover. Same stance as delegateDashboard polling.
          console.warn(`[garageService] garage refresh failed for ${garageId}:`, err);
        }
      } finally {
        requestInFlight = false;
      }
    };

    void loadOnce();
    // Tier 2 (owner-approved 2026-12): the live WebSocket room is the fast
    // path for dashboard numbers; the poll is demoted to a slow truth anchor
    // that reconciles anything a missed event could have skipped.
    const GARAGE_REFRESH_MS = 300_000;
    const GARAGE_MIN_GAP_MS = 60_000;
    const refreshIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (Date.now() - lastLoadAt < GARAGE_MIN_GAP_MS) return;
      void loadOnce();
    };
    const refresh = window.setInterval(refreshIfVisible, GARAGE_REFRESH_MS);
    document.addEventListener('visibilitychange', refreshIfVisible);

    return () => {
      cancelled = true;
      window.clearInterval(refresh);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      trackerUnsub();
    };
  },

  createGarage: async (data: any, idempotencyKey?: string, validationOptions?: Parameters<typeof validateGarageCreation>[1]): Promise<{ success: boolean; id?: string; error?: string }> => {
    const validation = validateGarageCreation(data, validationOptions);
    if (!validation.valid) {
      return { success: false, error: validation.errors.join(' — ') };
    }

    try {
      const json = await apiFetch('/api/garages/create', {
        method: 'POST',
        body: idempotencyKey ? { ...data, idempotencyKey } : data,
        timeoutMs: 60_000
      });

      return { success: true, id: json.id };
    } catch (err: any) {
      if (err.message === 'PIN_ALREADY_TAKEN' || err.message === 'PIN_PREVIOUSLY_USED') {
        // Fallback or detailed error handled by server, we can match and format
        return { success: false, error: 'رمز الدخول مستخدم بالفعل' };
      }
      // Phase 1.3 (owner connected-audit): the Worker is now authoritative for
      // garage name/phone uniqueness (server/garageIdentity.ts). Map its
      // distinct codes to Arabic user-facing messages instead of leaking
      // raw error codes into the admin/delegate toast.
      if (err.message === 'GARAGE_NAME_TAKEN') {
        return { success: false, error: 'اسم الجراج مستخدم بالفعل في جراج آخر' };
      }
      if (err.message === 'GARAGE_PHONE_TAKEN') {
        return { success: false, error: 'رقم الهاتف مستخدم بالفعل في حساب آخر' };
      }
      return { success: false, error: err.message || 'حدث خطأ أثناء إنشاء الجراج' };
    }
  },

  updateGarage: async (id: string, data: Partial<Garage>) => {
    try {
      const newPin = data.pin || (data as any).ownerPin;
      if (newPin) {
        await apiFetch('/api/people/update-pin', {
          method: 'POST',
          body: { entityType: 'garages', entityId: id, newPin }
        });
      }

      const payload: any = { ...data };
      delete payload.pin;
      delete payload.ownerPin;

      if (Object.keys(payload).length > 0) {
        await apiFetch('/api/garages/update', {
          method: 'POST',
          body: { id, ...payload }
        });
      }
    } catch (error) {
      handleServiceError(error, OperationType.UPDATE, `garages/${id}`);
      throw error;
    }
  },

  // Phase 2 (owner connected-audit plan): admin maintenance healer - recount
  // inside vehicles from the actual vehicle records and heal both counter
  // copies (garage doc + maintained summary) server-side. Returns the
  // authoritative post-recalc count.
  // BFF read (Phase 5): the Worker's garage detail route is the single read
  // path; a 404 maps to null exactly like the removed direct getDoc.
  getGarageById: async (id: string): Promise<Garage | null> => {
    try {
      const data = await apiFetch<{ success: boolean; garage: Garage }>(`/api/garages/${encodeURIComponent(id)}`);
      return (data.garage as Garage) ?? null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      handleServiceError(error, OperationType.GET, `garages/${id}`);
      throw error;
    }
  },

};
