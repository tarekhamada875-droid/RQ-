import { handleServiceError, OperationType } from '../utils/serviceErrors';
import { apiFetch, ApiError } from '../api/apiClient';
import type { Garage } from '../types';
import { validateGarageCreation, type GarageCreationInput } from '../domain/garage/validation';
import { listenerTracker } from '../utils/listenerTracker';

export interface GaragePackageSale {
  id: string;
  garageId: string;
  packageName: string;
  days: number;
  priceEgp: number;
  createdAt: number;
}

export interface GaragePackageOption {
  id: string;
  name: string;
  days: number;
  priceEgp: number;
  golden?: boolean;
}

export interface GaragePaymentRequestResult {
  success: boolean;
  id: string;
}

type GaragePageCursor = string;

interface GaragePage {
  garages: Garage[];
  lastDoc: GaragePageCursor | null;
  hasMore: boolean;
}

type WorkerGaragePage = { garages: Garage[]; hasMore: boolean; nextCursor: string | null };

export const garageService = {

  // The garage's own package purchase history ("تاريخ الباقات" page). The
  // server derives the garage from the session — a garage can never read
  // another garage's sales.
  getMyPackageSales: async (before?: string | number | null): Promise<{ sales: GaragePackageSale[]; hasMore: boolean; nextCursor: string | null }> => {
    const params = new URLSearchParams({ limit: '50' });
    if (before) params.set('before', String(before));
    const response = await apiFetch<{ success: boolean; sales: GaragePackageSale[]; hasMore: boolean; nextCursor: string | null }>(`/api/garages/package-sales?${params.toString()}`);
    return { sales: response.sales ?? [], hasMore: response.hasMore ?? false, nextCursor: response.nextCursor ?? null };
  },

  // The package catalog — readable by any signed-in role, including garages
  // (view-only for garage owners; package activation stays admin-only).
  getPackages: async (): Promise<GaragePackageOption[]> => {
    const response = await apiFetch<{ success: boolean; packages?: GaragePackageOption[] }>('/api/packages');
    return response.packages ?? [];
  },

  // Direct renewal request (owner decision 2027-01): the garage owner sends
  // a payment request straight to the admin — package, wallet number, and
  // the phone number they transferred from. The server derives the garage
  // from the session; the request alone never proves payment. The caller
  // keeps ONE idempotency key per submission (stable across retries) so a
  // retry after a network failure cannot create a second request.
  createGaragePaymentRequest: async (packageId: string, senderPhone: string, idempotencyKey: string): Promise<GaragePaymentRequestResult> => {
    const response = await apiFetch<GaragePaymentRequestResult>('/api/garages/package-requests', {
      method: 'POST',
      body: { packageId, senderPhone, idempotencyKey },
    });
    return { success: response.success === true, id: response.id ?? '' };
  },

  getAdminGaragesPage: async (pageSize = 50, lastDocRef: GaragePageCursor | null = null): Promise<GaragePage> => {
    try {
      const params = new URLSearchParams({ limit: String(pageSize) });
      if (lastDocRef) params.set('cursor', lastDocRef);
      const page = await apiFetch<WorkerGaragePage>(`/api/garages?${params.toString()}`, lastDocRef ? {} : { cacheTtlMs: 60_000 });
      return { garages: page.garages, lastDoc: page.nextCursor, hasMore: page.hasMore };
    } catch (error) {
      console.warn('Failed to load admin garage page:', error);
      handleServiceError(error, OperationType.LIST, 'garages/admin-page');
      throw error;
    }
  },

  searchAdminGarages: async (query: string): Promise<Garage[]> => {
    const params = new URLSearchParams({ limit: '50', q: query.trim() });
    const page = await apiFetch<WorkerGaragePage>(`/api/garages?${params.toString()}`);
    return page.garages ?? [];
  },

  // BFF refresh (Phase 5): the current-garage doc is polled from the Worker
  // (GET /api/garages/:id) on a fixed cadence. Same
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

  createGarage: async (data: GarageCreationInput, idempotencyKey?: string, validationOptions?: Parameters<typeof validateGarageCreation>[1]): Promise<{ success: boolean; id?: string; error?: string }> => {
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
    } catch (err: unknown) {
      const message = (err as { message?: string } | null | undefined)?.message;
      if (message === 'PIN_ALREADY_TAKEN' || message === 'PIN_PREVIOUSLY_USED') {
        // Fallback or detailed error handled by server, we can match and format
        return { success: false, error: 'رمز الدخول مستخدم بالفعل' };
      }
      if (message === 'GARAGE_NAME_TAKEN') {
        return { success: false, error: 'اسم الجراج مستخدم بالفعل في جراج آخر' };
      }
      if (message === 'GARAGE_PHONE_TAKEN') {
        return { success: false, error: 'رقم الهاتف مستخدم بالفعل في حساب آخر' };
      }
      return { success: false, error: message || 'حدث خطأ أثناء إنشاء الجراج' };
    }
  },

  updateGarage: async (id: string, data: Partial<Garage> & { pin?: string; ownerPin?: string }) => {
    try {
      const newPin = data.pin || data.ownerPin;
      if (newPin) {
        await apiFetch('/api/people/update-pin', {
          method: 'POST',
          body: { entityType: 'garages', entityId: id, newPin }
        });
      }

      const payload: Partial<Garage> & { pin?: string; ownerPin?: string } = { ...data };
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
