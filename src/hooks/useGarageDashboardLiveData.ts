import { useEffect, useMemo, useState } from 'react';
import { adminService } from '../services';
import type { SubscriberPageInfo } from '../services/adminService';
import type { Subscriber } from '../types';

export interface SharedSubscriberPage extends SubscriberPageInfo {
  garageId: string | null;
  subscribers: Subscriber[];
  hasSnapshot: boolean;
}

interface SubscriberState extends SharedSubscriberPage {}

const EMPTY_SUBSCRIBER_PAGE: SharedSubscriberPage = {
  garageId: null,
  subscribers: [],
  lastDoc: null,
  hasMore: false,
  hasSnapshot: false,
};

export interface UseGarageDashboardLiveDataOptions {
  garageId?: string;
  isAuthenticated: boolean;
  shouldSubscribeToSubscribers: boolean;
}

/**
 * Owns the garage dashboard's on-demand first subscriber-page data.
 * The credit-grant history page fetches its own ledger over the Worker API
 * (single data source — the duplicate activity-log listener was removed).
 */
export function useGarageDashboardLiveData({
  garageId,
  isAuthenticated,
  shouldSubscribeToSubscribers,
}: UseGarageDashboardLiveDataOptions) {
  const [subscriberState, setSubscriberState] = useState<SubscriberState>(EMPTY_SUBSCRIBER_PAGE);

  useEffect(() => {
    if (!garageId || !isAuthenticated || !shouldSubscribeToSubscribers) {
      setSubscriberState({
        ...EMPTY_SUBSCRIBER_PAGE,
        garageId: garageId ?? null,
      });
      return;
    }

    let active = true;
    setSubscriberState({
      ...EMPTY_SUBSCRIBER_PAGE,
      garageId,
    });

    const unsubscribe = adminService.subscribeToSubscribers(garageId, (subscribers, page) => {
      if (!active) return;
      setSubscriberState({
        garageId,
        subscribers,
        lastDoc: page.lastDoc,
        hasMore: page.hasMore,
        hasSnapshot: true,
      });
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [garageId, isAuthenticated, shouldSubscribeToSubscribers]);

  const subscriberPage = useMemo(() => {
    if (
      !isAuthenticated ||
      !shouldSubscribeToSubscribers ||
      subscriberState.garageId !== garageId
    ) {
      return {
        ...EMPTY_SUBSCRIBER_PAGE,
        garageId: garageId ?? null,
      };
    }
    return subscriberState;
  }, [garageId, isAuthenticated, shouldSubscribeToSubscribers, subscriberState]);

  return {
    subscriberPage,
  };
}
