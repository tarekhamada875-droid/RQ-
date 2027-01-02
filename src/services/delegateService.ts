import { handleServiceError, OperationType } from '../utils/serviceErrors';
import { apiFetch } from '../api/apiClient';
import type { Delegate, Garage } from '../types';
import type { ErrorLike } from '../utils/errors';

interface DelegateDashboardData {
  delegate: Delegate;
  garages: Garage[];
  pagination: Record<DelegateDashboardSection, { hasMore: boolean; nextCursor: string | null }>;
}

type DelegateDashboardSection = 'createdGarages' | 'referredGarages';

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
    } catch (error: unknown) {
      if ((error as ErrorLike).message === 'PIN_ALREADY_TAKEN' || (error as ErrorLike).message === 'PIN_PREVIOUSLY_USED') {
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
    } catch (error: unknown) {
      if ((error as ErrorLike).message === 'PIN_ALREADY_TAKEN' || (error as ErrorLike).message === 'PIN_PREVIOUSLY_USED') {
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
    } catch (error: unknown) {
      handleServiceError(error, OperationType.UPDATE, `delegates/${id}`);
      throw error;
    }
  },
};
