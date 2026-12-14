import { apiCall } from '../api/apiCall';
import type { DelegateCreditRequest } from './delegateService';
import type { Garage } from '../types';

export interface PendingQueuesSnapshot {
  pendingGarages: Garage[];
  garagesHasMore: boolean;
  creditRequests: DelegateCreditRequest[];
  creditRequestsHasMore: boolean;
}

export const adminBillingService = {
  adminGrantGarageCredits: async (garageId: string, command: { amount?: number; paymentAmountEgp: number; reason: string; paymentConfirmed: boolean; idempotencyKey: string }): Promise<any> => {
    return apiCall(`/api/garages/${encodeURIComponent(garageId)}/credit-grants`, {
      method: 'POST',
      body: command
    });
  },

  adminCorrectGarageCredits: async (garageId: string, command: { amount: number; reason: string; idempotencyKey: string }): Promise<any> => {
    return apiCall(`/api/garages/${encodeURIComponent(garageId)}/credit-corrections`, {
      method: 'POST',
      body: command
    });
  },

  // Per-garage credit price (owner decision 2026-11-18): admin-only, preset-only.
  // `egpPerCredit` is the DISPLAY unit (e.g. 0.75); the Worker stores its inverse
  // as garages/{id}.creditRateOverride. `clear: true` removes the override so the
  // garage follows the global rate again. Garages never see this value.
  setGarageCreditRate: async (garageId: string, command: { egpPerCredit?: number; clear?: boolean }): Promise<any> => {
    return apiCall(`/api/garages/${encodeURIComponent(garageId)}/credit-rate`, {
      method: 'POST',
      body: command
    });
  },

  getGarageCreditLedger: async (garageId: string): Promise<any[]> => {
    // PERF (owner debug audit 2026-11-17, finding F5): the recharge-history
    // screen only renders paid_grant rows — ask the server to filter so the
    // other ledger kinds never cross the wire (measured 24KB → mostly waste).
    return apiCall<any[]>(`/api/garages/${encodeURIComponent(garageId)}/credit-ledger?limit=50&kind=paid_grant`);
  },

  // ── Credit requests (delegate → admin) ───────────────────────────────
  getPendingQueues: async (): Promise<PendingQueuesSnapshot> => {
    // Server-authoritative pending queues (Phase 1 fix, owner audit
    // 2026-12-05): one call feeds the admin Requests view AND the tab badge.
    // The Worker queries both collections directly by status — the pending
    // garages queue is complete no matter what the paginated UI list has
    // loaded, and both queues carry an explicit hasMore signal instead of
    // silently truncating.
    const res = await apiCall<{
      pendingGarages: Garage[];
      garagesHasMore: boolean;
      creditRequests: DelegateCreditRequest[];
      creditRequestsHasMore: boolean;
    }>('/api/admin/pending-queues');
    return {
      pendingGarages: res.pendingGarages || [],
      garagesHasMore: res.garagesHasMore === true,
      creditRequests: res.creditRequests || [],
      creditRequestsHasMore: res.creditRequestsHasMore === true,
    };
  },

  // Per-garage pricing: the response carries the real conversion —
  // `creditsGranted` = round(paymentAmountEgp × this garage's rate), plus the
  // resulting balance, so the UI never has to guess the 1:1 assumption.
  approveCreditRequest: async (requestId: string): Promise<{ credits: number; creditsGranted?: number; paymentAmountEgp?: number; commissionGranted: boolean; commissionAmount: number }> => {
    return apiCall(`/api/admin/credit-requests/${encodeURIComponent(requestId)}/approve`, {
      method: 'POST',
    });
  },

  rejectCreditRequest: async (requestId: string, rejectionReason?: string): Promise<void> => {
    await apiCall(`/api/admin/credit-requests/${encodeURIComponent(requestId)}/reject`, {
      method: 'POST',
      body: rejectionReason ? { reason: rejectionReason } : {},
    });
  },
};
