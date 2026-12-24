import { apiFetch } from '../api/apiClient';
import { handleServiceError, OperationType } from '../utils/serviceErrors';
import { generateIdempotencyKey } from '../types/apiContracts';
import type { Subscriber } from '../types';
import type { SubscriberPageCursor, SubscriberPageInfo, SubscriberPage } from './adminServiceTypes';

export interface SubscriberInput {
  plateNumber: string;
  plateNumberRaw: string;
  ownerName: string;
  phone: string;
  garageId: string;
  startDate?: string;
  endDate?: string;
}

export const adminSubscriberService = {
  /**
   * First subscriber page via the Worker (BFF), fetched on demand when a
   * subscriber screen opens. One-shot by design (owner read/write-economy
   * decision, 2026-11-14): the returned unsubscribe is a no-op kept for
   * caller compatibility — there is no live listener anymore.
   */
  subscribeToSubscribers: (garageId: string, callback: (subscribers: Subscriber[], page: SubscriberPageInfo) => void) => {
    let cancelled = false;
    void getSubscriberPage(garageId, null)
      .then((page) => {
        if (!cancelled) callback(page.subscribers, { lastDoc: page.lastDoc, hasMore: page.hasMore });
      })
      .catch((err) => handleServiceError(err, OperationType.LIST, `garages/${garageId}/subscribers`));

    return () => {
      cancelled = true;
    };
  },


  getMoreSubscribers: async (garageId: string, lastDoc: SubscriberPageCursor): Promise<SubscriberPage> => {
    return getSubscriberPage(garageId, lastDoc);
  },


  addSubscriber: async (garageId: string, subscriberData: SubscriberInput) => {
    try {
      const res = await apiFetch('/api/subscribers/add', {
        method: 'POST',
        body: { garageId, subscriberData, idempotencyKey: generateIdempotencyKey('subscriber_add') }
      });
      return res.id;
    } catch (error) {
      handleServiceError(error, OperationType.CREATE, `garages/${garageId}/subscribers`);
      throw error;
    }
  },


  renewSubscriber: async (garageId: string, subscriberId: string, newDates: { startDate: string, endDate: string }) => {
    try {
      await apiFetch('/api/subscribers/renew', {
        method: 'POST',
        body: { garageId, subscriberId, newDates, idempotencyKey: generateIdempotencyKey('subscriber_renew') }
      });
      return true;
    } catch (error) {
      handleServiceError(error, OperationType.UPDATE, `garages/${garageId}/subscribers/${subscriberId}/renew`);
      throw error;
    }
  },


  updateSubscriber: async (garageId: string, subscriberId: string, subscriberData: SubscriberInput) => {
    try {
      await apiFetch('/api/subscribers/update', {
        method: 'POST',
        body: { garageId, subscriberId, subscriberData, idempotencyKey: generateIdempotencyKey('subscriber_update') }
      });
    } catch (error) {
      handleServiceError(error, OperationType.UPDATE, `garages/${garageId}/subscribers`);
      throw error;
    }
  },


  deleteSubscriber: async (garageId: string, subscriberId: string) => {
    try {
      await apiFetch('/api/subscribers/delete', {
        method: 'POST',
        body: { garageId, subscriberId, idempotencyKey: generateIdempotencyKey('subscriber_delete') }
      });
    } catch (error) {
      handleServiceError(error, OperationType.DELETE, `garages/${garageId}/subscribers`);
      throw error;
    }
  },


  getSubscriberByPlateOnce: async (garageId: string, rawPlate: string): Promise<Subscriber | null> => {
    try {
      const params = new URLSearchParams({ plate: rawPlate });
      const data = await apiFetch<{ success: boolean; data: { subscriber: Subscriber | null } }>(`/api/garages/${encodeURIComponent(garageId)}/subscribers/by-plate?${params.toString()}`);
      return data.data?.subscriber ?? null;
    } catch (err) {
      console.error('Error fetching subscriber by plate:', err);
      throw err;
    }
  },

};

async function getSubscriberPage(garageId: string, cursor: SubscriberPageCursor): Promise<SubscriberPage> {
  const params = new URLSearchParams();
  if (cursor) params.set('cursor', cursor);
  const data = await apiFetch<{
    success: boolean;
    data: { subscribers: Subscriber[]; nextCursor: string | null; hasMore: boolean };
  }>(`/api/garages/${encodeURIComponent(garageId)}/subscribers?${params.toString()}`);
  return {
    subscribers: data.data?.subscribers ?? [],
    lastDoc: data.data?.nextCursor ?? null,
    hasMore: Boolean(data.data?.hasMore),
  };
}

export interface SubscribersDeltaPage {
  changed: Subscriber[];
  deletedIds: string[];
  deletionsTruncated: boolean;
  activeCount: number;
  serverTime: number;
  syncCursor?: number | null;
  fullSyncRequired?: boolean;
  nextCursor: SubscriberPageCursor;
  hasMore: boolean;
}

/**
 * One notebook synchronization page. The legacy numeric watermark remains in
 * the request; an optional event cursor selects database-ordered deltas.
 * The response also carries the active count and full-resync signal.
 */
export async function getSubscribersDelta(
  garageId: string,
  sinceMs: number,
  cursor: SubscriberPageCursor,
  syncCursor?: number | null
): Promise<SubscribersDeltaPage> {
  const params = new URLSearchParams({ since: String(Math.max(0, Math.floor(sinceMs))) });
  if (cursor) params.set('cursor', cursor);
  if (syncCursor !== undefined && syncCursor !== null) params.set('syncCursor', String(syncCursor));
  const data = await apiFetch<{
    success: boolean;
    data: {
      changed: Subscriber[];
      deletedIds: string[];
      deletionsTruncated: boolean;
      activeCount: number;
      serverTime: number;
      syncCursor?: number | null;
      fullSyncRequired?: boolean;
      nextCursor: string | null;
      hasMore: boolean;
    };
  }>(`/api/garages/${encodeURIComponent(garageId)}/subscribers/delta?${params.toString()}`);
  return {
    changed: data.data?.changed ?? [],
    deletedIds: data.data?.deletedIds ?? [],
    deletionsTruncated: Boolean(data.data?.deletionsTruncated),
    activeCount: Number(data.data?.activeCount ?? 0),
    serverTime: Number(data.data?.serverTime ?? 0),
    syncCursor: data.data?.syncCursor === undefined || data.data?.syncCursor === null
      ? null
      : Number(data.data.syncCursor),
    fullSyncRequired: Boolean(data.data?.fullSyncRequired),
    nextCursor: data.data?.nextCursor ?? null,
    hasMore: Boolean(data.data?.hasMore),
  };
}
