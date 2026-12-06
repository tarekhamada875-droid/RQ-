import { apiFetch } from '../api/apiClient';
import { handleFirestoreError, OperationType } from '../utils/serviceErrors';
import { generateIdempotencyKey } from '../types/apiContracts';
import type { Subscriber } from '../types';
import type { SubscriberPageCursor, SubscriberPageInfo, SubscriberPage } from './adminServiceTypes';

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
      .catch((err) => handleFirestoreError(err, OperationType.LIST, `garages/${garageId}/subscribers`));

    return () => {
      cancelled = true;
    };
  },


  getMoreSubscribers: async (garageId: string, lastDoc: SubscriberPageCursor): Promise<SubscriberPage> => {
    return getSubscriberPage(garageId, lastDoc);
  },


  addSubscriber: async (garageId: string, subscriberData: any) => {
    try {
      const res = await apiFetch('/api/subscribers/add', {
        method: 'POST',
        body: { garageId, subscriberData, idempotencyKey: generateIdempotencyKey('subscriber_add') }
      });
      return res.id;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `garages/${garageId}/subscribers`);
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
      handleFirestoreError(error, OperationType.UPDATE, `garages/${garageId}/subscribers/${subscriberId}/renew`);
      throw error;
    }
  },


  updateSubscriber: async (garageId: string, subscriberId: string, subscriberData: any) => {
    try {
      await apiFetch('/api/subscribers/update', {
        method: 'POST',
        body: { garageId, subscriberId, subscriberData, idempotencyKey: generateIdempotencyKey('subscriber_update') }
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `garages/${garageId}/subscribers`);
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
      handleFirestoreError(error, OperationType.DELETE, `garages/${garageId}/subscribers`);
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
