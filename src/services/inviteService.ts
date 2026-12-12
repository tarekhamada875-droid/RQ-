/**
 * PR K — invite-a-garage-owner client service (issue #1080).
 *
 * Wraps the public + admin invite endpoints exposed by
 * server/inviteRoutes.ts. Public calls (submitRequest, getStatus) require
 * no session; garage-scoped and admin calls ride the existing Worker auth
 * baked into apiCall.
 *
 * Audit note: apiCall throws ApiError on `{success:false}` envelopes —
 * the try/catch around the public calls converts that into the same
 * `{success:false, error}` shape callers expect, while success payloads
 * pass through unchanged (the Worker returns the data inline, no `data`
 * wrapper, so apiCall returns the envelope as-is).
 */

import { apiCall } from '../api/apiCall';

export interface InviteRequestPayload {
  name: string;
  phone: string;
  hourlyRate: number;
  overnightRate: number;
  ref?: string;
}

export interface InviteSubmitResponse {
  success: boolean;
  pin?: string;
  warning?: string;
  requestId?: string;
  error?: string;
}

export interface InviteStatusResponse {
  success: boolean;
  status?: string;
  message?: string;
  error?: string;
}

export interface InviteReferralsResponse {
  success: boolean;
  invitedCount?: number;
  waitingFirstPurchase?: number;
}

export interface AdminInviteRequest {
  id: string;
  name: string;
  phone: string;
  hourlyRate: number;
  overnightRate: number;
  referredByGarageName: string | null;
  createdAt: number;
}

export interface AdminInviteRequestsResponse {
  success: boolean;
  requests?: AdminInviteRequest[];
}

export interface InviteApproveResponse {
  success: boolean;
  garageId?: string;
  pinBound?: boolean;
  message?: string;
  error?: string;
}

export const inviteService = {
  submitRequest: async (data: InviteRequestPayload): Promise<InviteSubmitResponse> => {
    try {
      return await apiCall<InviteSubmitResponse>('/api/invite/request', { method: 'POST', body: data });
    } catch (err: any) {
      return { success: false, error: err.message || 'حدث خطأ' };
    }
  },

  getStatus: async (phone: string): Promise<InviteStatusResponse> => {
    try {
      return await apiCall<InviteStatusResponse>(`/api/invite/status?phone=${encodeURIComponent(phone)}`);
    } catch (err: any) {
      return { success: false, error: err.message || 'حدث خطأ' };
    }
  },

  getReferrals: async (): Promise<InviteReferralsResponse> => {
    return await apiCall<InviteReferralsResponse>('/api/invite/referrals');
  },

  getAdminRequests: async (): Promise<AdminInviteRequestsResponse> => {
    return await apiCall<AdminInviteRequestsResponse>('/api/admin/invite-requests');
  },

  approveRequest: async (id: string, grantTrial: boolean): Promise<InviteApproveResponse> => {
    try {
      return await apiCall<InviteApproveResponse>(
        `/api/admin/invite-requests/${encodeURIComponent(id)}/approve`,
        { method: 'POST', body: { grantTrial } }
      );
    } catch (err: any) {
      return { success: false, error: err.message || 'حدث خطأ' };
    }
  },

  rejectRequest: async (id: string): Promise<{ success: boolean; error?: string }> => {
    try {
      return await apiCall<{ success: boolean; error?: string }>(
        `/api/admin/invite-requests/${encodeURIComponent(id)}/reject`,
        { method: 'POST' }
      );
    } catch (err: any) {
      return { success: false, error: err.message || 'حدث خطأ' };
    }
  },
};
