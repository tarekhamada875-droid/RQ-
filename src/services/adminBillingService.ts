import { apiCall } from '../api/apiCall';
import type { DelegatePackageRequest } from './delegateService';
import type { Garage } from '../types';

export interface PendingQueuesSnapshot {
  pendingGarages: Garage[];
  garagesHasMore: boolean;
  packageRequests: DelegatePackageRequest[];
  packageRequestsHasMore: boolean;
}

export interface PackageDefLike {
  id: string;
  name: string;
  days: number;
  priceEgp: number;
  availableToDelegates: boolean;
  golden?: boolean;
}

export interface AdminGarageSale {
  id: string;
  packageName: string;
  days: number;
  priceEgp: number;
  createdAt: number;
}

export const adminBillingService = {
  // ── Package catalog (admin-defined; the whole billing surface) ────────
  getPackages: async (): Promise<PackageDefLike[]> => {
    const res = await apiCall<{ success: boolean; packages: PackageDefLike[] }>('/api/packages');
    return res.packages || [];
  },

  adminSavePackages: async (packages: PackageDefLike[]): Promise<void> => {
    await apiCall('/api/admin/packages', {
      method: 'POST',
      body: { packages }
    });
  },

  // Admin puts days on a garage directly (walk-in sale).
  adminActivatePackage: async (garageId: string, packageId: string, idempotencyKey: string): Promise<unknown> => {
    return apiCall('/api/admin/activate-package', {
      method: 'POST',
      body: { garageId, packageId, idempotencyKey }
    });
  },

  // The garage's purchase history, seen from the admin garage-details page.
  getGarageSales: async (garageId: string, limit = 5): Promise<AdminGarageSale[]> => {
    const res = await apiCall<{ success: boolean; sales?: AdminGarageSale[] }>(
      `/api/admin/garage-sales?garageId=${encodeURIComponent(garageId)}&limit=${limit}`,
      { method: 'GET' }
    );
    return res.sales ?? [];
  },

  // ── Package requests (delegate → admin) ──────────────────────────────
  getPendingQueues: async (): Promise<PendingQueuesSnapshot> => {
    // Server-authoritative pending queues: one call feeds the admin
    // Requests view AND the tab badge. The Worker queries both collections
    // directly by status — the pending garages queue is complete no matter
    // what the paginated UI list has loaded, and both queues carry an
    // explicit hasMore signal instead of silently truncating.
    const res = await apiCall<{
      pendingGarages: Garage[];
      garagesHasMore: boolean;
      packageRequests: DelegatePackageRequest[];
      packageRequestsHasMore: boolean;
    }>('/api/admin/pending-queues');
    return {
      pendingGarages: res.pendingGarages || [],
      garagesHasMore: res.garagesHasMore === true,
      packageRequests: res.packageRequests || [],
      packageRequestsHasMore: res.packageRequestsHasMore === true,
    };
  },

  approvePackageRequest: async (requestId: string, idempotencyKey: string): Promise<unknown> => {
    return apiCall(`/api/admin/package-requests/${encodeURIComponent(requestId)}/approve`, {
      method: 'POST',
      body: {},
      headers: { 'idempotency-key': idempotencyKey },
    });
  },

  rejectPackageRequest: async (requestId: string, rejectionReason?: string): Promise<void> => {
    await apiCall(`/api/admin/package-requests/${encodeURIComponent(requestId)}/reject`, {
      method: 'POST',
      body: rejectionReason ? { reason: rejectionReason } : {},
    });
  },
};
