import { useMemo } from 'react';
import type { SubscriberPageInfo } from '../services/adminService';
import type { Subscriber } from '../types';
import { useNotebookSubscribers } from './useNotebookSubscribers';

export interface SharedSubscriberPage extends SubscriberPageInfo {
  garageId: string | null;
  subscribers: Subscriber[];
  hasSnapshot: boolean;
}

const EMPTY_SUBSCRIBER_PAGE: SharedSubscriberPage = {
  garageId: null,
  subscribers: [],
  lastDoc: null,
  hasMore: false,
  hasSnapshot: false,
};

interface UseGarageDashboardLiveDataOptions {
  garageId?: string;
  isAuthenticated: boolean;
  shouldSubscribeToSubscribers: boolean;
}

export function useGarageDashboardLiveData({
  garageId,
  isAuthenticated,
  shouldSubscribeToSubscribers,
}: UseGarageDashboardLiveDataOptions) {
  const enabled = Boolean(garageId && isAuthenticated && shouldSubscribeToSubscribers);
  const { subscribers, isInitialLoad } = useNotebookSubscribers(garageId, enabled);

  const subscriberPage = useMemo<SharedSubscriberPage>(() => {
    if (!enabled || !garageId) {
      return { ...EMPTY_SUBSCRIBER_PAGE, garageId: garageId ?? null };
    }
    return {
      garageId,
      subscribers,
      lastDoc: null,
      hasMore: false,
      hasSnapshot: !isInitialLoad,
    };
  }, [enabled, garageId, subscribers, isInitialLoad]);

  return { subscriberPage };
}
