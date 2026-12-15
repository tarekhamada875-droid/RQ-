import { handleServiceError, OperationType } from '../utils/serviceErrors';
import { apiFetch } from '../api/apiClient';
import type { Delegate, Garage } from '../types';

interface DelegateDashboardData {
  delegate: Delegate;
  garages: Garage[];
  pagination: Record<DelegateDashboardSection, { hasMore: boolean; nextCursor: string | null }>;
}

type DelegateDashboardSection = 'createdGarages' | 'referredGarages';

export interface DelegatePackageSale {
  id: string;
  garageId: string;
  garageName: string;
  packageName: string;
  days: number;
  priceEgp: number;
  commissionEgp: number;
  createdAt: number;
}

export interface DelegatePackageRequest {
  id: string;
  garageId: string;
  garageName: string;
  delegateId: string;
  delegateName: string;
  packageId: string;
  packageName: string;
  /** Days the package adds to the garage's expiry when approved. */
  days: number;
  /** EGP the delegate collects from the garage for the package. */
  priceEgp: number;
  /** The delegate's flat commission, credited to the unsettled balance on approval. */
  commissionEgp: number;
  status: 'pending' | 'approved' | 'rejected';
  /** Optional note the admin typed when rejecting (audit 2026-12-14). */
  rejectionReason?: string | null;
  createdAt: number;
  reviewedAt: number | null;
}

export interface DelegateDashboardPage {
  // Perf audit F1: the Worker used to send the same page twice (`garages` + `items`);
  // it now sends the named key only.
  garages: Garage[];
  hasMore: boolean;
  nextCursor: string | null;
}

interface DelegatePage {
  delegates: Delegate[];
  lastDoc: string | null;
  hasMore: boolean;
}

async function createSettlementIdempotencyKey(delegateId: string, totalRechargedAmount: number, lastSettledAt?: unknown): Promise<string> {
  let settlementMarker = 'initial';
  if (lastSettledAt instanceof Date && !Number.isNaN(lastSettledAt.getTime())) {
    settlementMarker = lastSettledAt.toISOString();
  } else if (lastSettledAt && typeof lastSettledAt === 'object' && 'toDate' in lastSettledAt && typeof lastSettledAt.toDate === 'function') {
    const date = lastSettledAt.toDate();
    if (date instanceof Date && !Number.isNaN(date.getTime())) settlementMarker = date.toISOString();
  } else if (typeof lastSettledAt === 'string' && lastSettledAt.trim()) {
    settlementMarker = lastSettledAt.trim();
  }
  const signature = `${delegateId}|${Number(totalRechargedAmount)}|${settlementMarker}`;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `delegate_settle_${hex}`;
}

export const delegateService = {
  getDashboardData: async (delegateId: string, options?: { includeDelegate?: boolean }): Promise<DelegateDashboardData> => {
    // PR-D piggyback: when the client has a fresh delegate doc snapshot from
    // useGarageSession's session-guard onSnapshot, pass includeDelegate=false to
    // skip the Worker's delegate doc read. The response.delegate will be null;
    // the caller is responsible for using its cached snapshot instead.
    const includeDelegate = options?.includeDelegate !== false;
    const url = includeDelegate ? '/api/delegates/dashboard' : '/api/delegates/dashboard?includeDelegate=false';
    const response = await apiFetch<DelegateDashboardData & { success: boolean }>(url);
    // Only verify scope when the server actually returned a delegate doc.
    if (response.delegate && response.delegate.id !== delegateId) throw new Error('DELEGATE_SCOPE_MISMATCH');
    return response;
  },

  getDashboardDataPage: async (delegateId: string, section: DelegateDashboardSection, cursor: string): Promise<DelegateDashboardPage> => {
    const params = new URLSearchParams({ section, limit: '50', cursor });
    const response = await apiFetch<DelegateDashboardPage & { delegate: Delegate }>(`/api/delegates/dashboard?${params.toString()}`);
    if (response.delegate.id !== delegateId) throw new Error('DELEGATE_SCOPE_MISMATCH');
    return response;
  },

  addDelegate: async (data: Omit<Delegate, 'id'>) => {
    try {
      const res = await apiFetch('/api/delegates/create', {
        method: 'POST',
        body: data
      });
      return { id: res.id };
    } catch (error: any) {
      if (error.message === 'PIN_ALREADY_TAKEN' || error.message === 'PIN_PREVIOUSLY_USED') {
        throw new Error('الرمز مستخدم بالفعل', { cause: error });
      }
      throw error;
    }
  },

  removeDelegate: async (id: string) => {
    try {
      await apiFetch('/api/delegates/delete', {
        method: 'POST',
        body: { id }
      });
    } catch (error) {
      handleServiceError(error, OperationType.DELETE, `delegates/${id}`);
      throw error;
    }
  },

  getAdminDelegatesPage: async (pageSize = 50, lastDocRef: string | null = null): Promise<DelegatePage> => {
    try {
      const params = new URLSearchParams({ limit: String(pageSize) });
      if (lastDocRef) params.set('cursor', lastDocRef);
      // PERF (owner debug audit 2026-11-17, finding F7): 60s SWR cache on the
      // reset fetch only (see garageService.getAdminGaragesPage).
      const page = await apiFetch<{ delegates: Delegate[]; hasMore: boolean; nextCursor: string | null }>(
        `/api/admin/delegates?${params.toString()}`,
        lastDocRef ? {} : { cacheTtlMs: 60_000 }
      );
      return { delegates: page.delegates, lastDoc: page.nextCursor, hasMore: page.hasMore };
    } catch (error) {
      handleServiceError(error, OperationType.LIST, 'delegates/admin-page');
      throw error;
    }
  },



  updateDelegate: async (id: string, data: Partial<Delegate>) => {
    try {
      const { pin: _pin, ...otherFields } = data;
      if (Object.keys(otherFields).length > 0 || data.pin) {
        await apiFetch('/api/delegates/update', {
          method: 'POST',
          body: { id, ...otherFields, ...(data.pin ? { pin: data.pin } : {}) }
        });
      }
    } catch (error: any) {
      if (error.message === 'PIN_ALREADY_TAKEN' || error.message === 'PIN_PREVIOUSLY_USED') {
        throw new Error('الرمز مستخدم بالفعل', { cause: error });
      }
      handleServiceError(error, OperationType.UPDATE, `delegates/${id}`);
      throw error;
    }
  },

  settleDelegateAccount: async (id: string, totalRechargedAmount: number, lastSettledAt?: unknown) => {
    try {
      const idempotencyKey = await createSettlementIdempotencyKey(id, totalRechargedAmount, lastSettledAt);
      return await apiFetch('/api/delegates/settle-account', {
        method: 'POST',
        body: { id, idempotencyKey }
      });
    } catch (error: any) {
      handleServiceError(error, OperationType.UPDATE, `delegates/${id}`);
      throw error;
    }
  },

  // ── Package requests (delegate → admin) ──────────────────────────────
  createPackageRequest: async (garageId: string, packageId: string): Promise<{ id: string }> => {
    const res = await apiFetch<{ success: boolean; id: string }>('/api/delegates/package-requests', {
      method: 'POST',
      body: { garageId, packageId },
    });
    return { id: res.id };
  },

  listMyPackageRequests: async (): Promise<DelegatePackageRequest[]> => {
    const res = await apiFetch<{ success: boolean; requests: DelegatePackageRequest[] }>('/api/delegates/package-requests');
    return res.requests || [];
  },

  // The delegate's own sales record: every package they sold. The server
  // derives the delegate from the session.
  listMyPackageSales: async (): Promise<DelegatePackageSale[]> => {
    const res = await apiFetch<{ success: boolean; sales: DelegatePackageSale[] }>('/api/delegates/package-sales');
    return res.sales || [];
  },

  listPackages: async (): Promise<Array<{ id: string; name: string; days: number; priceEgp: number; delegateCommissionEgp: number; availableToDelegates: boolean }>> => {
    const res = await apiFetch<{ success: boolean; packages: Array<{ id: string; name: string; days: number; priceEgp: number; delegateCommissionEgp: number; availableToDelegates: boolean }> }>('/api/packages');
    return res.packages || [];
  },

};

