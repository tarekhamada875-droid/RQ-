import { apiFetch } from '../api/apiClient';
import type { ActivityLog } from '../types';

export const adminActivityService = {
  getLatestCreditGrantLog: async (garageId: string): Promise<ActivityLog | null> => {
    if (!garageId) return null;
    try {
      const data = await apiFetch<{ success: boolean; data: { log: ActivityLog | null } }>(
        `/api/garages/${encodeURIComponent(garageId)}/credit-grant-logs/latest`
      );
      return data.data?.log ?? null;
    } catch (err) {
      console.warn('[adminService] getLatestCreditGrantLog failed:', err);
      return null;
    }
  },
};
