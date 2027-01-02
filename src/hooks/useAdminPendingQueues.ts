import { useState, useEffect, useRef, useCallback } from 'react';
import type { Garage } from '../types';
import type { GaragePaymentRequest } from '../types';
import { adminBillingService } from '../services/adminBillingService';
import type { PendingQueuesSnapshot } from '../services/adminBillingService';

/**
 * useAdminPendingQueues
 *
 * Server-authoritative pending queue for the admin dashboard (Phase 1 fix,
 * owner connected-audit findings #1 + #2, 2026-12-05).
 *
 * The admin's pending-garage queue used to be DERIVED from the paginated UI
 * list (first 50 garages by __name__, load-more on demand). Once the garages
 * collection passed 50 docs, pending garages outside the loaded pages
 * silently vanished from the Requests view and the tab badge — and any fetch
 * error was swallowed into a false "all clear" on the money queue.
 *
 * This hook reads the Worker's /api/admin/pending-queues endpoint instead:
 * both collections are queried DIRECTLY by status, so the queue is complete
 * regardless of what the paginated list has loaded, both queues carry an
 * explicit hasMore signal, and failures surface as an error state the view
 * must render (empty is never silently presented as broken).
 *
 * Poll cadence follows the house rule ("30s polls → piggyback or 90s"):
 * 90s interval, 60s minimum gap, only while the tab is visible, slow polls
 * never overlap. `refresh()` is exposed so post-approval actions re-sync
 * immediately.
 */
export function useAdminPendingQueues() {
  const [pendingGarages, setPendingGarages] = useState<Garage[]>([]);
  const [garagePaymentRequests, setGaragePaymentRequests] = useState<GaragePaymentRequest[]>([]);
  const [garagesHasMore, setGaragesHasMore] = useState(false);
  const [garagePaymentRequestsHasMore, setGaragePaymentRequestsHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(false);

  const requestInFlightRef = useRef(false);
  const lastLoadAtRef = useRef(0);
  const mountedRef = useRef(true);

  const loadQueues = useCallback(async () => {
    if (requestInFlightRef.current) return;
    requestInFlightRef.current = true;
    lastLoadAtRef.current = Date.now();
    try {
      const snapshot: PendingQueuesSnapshot = await adminBillingService.getPendingQueues();
      if (!mountedRef.current) return;
      setPendingGarages(snapshot.pendingGarages);
      setGaragePaymentRequests(snapshot.garagePaymentRequests);
      setGaragesHasMore(snapshot.garagesHasMore);
      setGaragePaymentRequestsHasMore(snapshot.garagePaymentRequestsHasMore);
      setError(false);
    } catch (err) {
      if (!mountedRef.current) return;
      // Fail loud — the admin must never read a stale/empty queue as
      // "nothing pending". The view renders this state with a retry.
      console.error('[useAdminPendingQueues] pending-queues fetch failed:', err);
      setError(true);
    } finally {
      requestInFlightRef.current = false;
      if (mountedRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadQueues();

    const POLL_MS = 90_000;
    const MIN_GAP_MS = 60_000;
    const refreshIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (Date.now() - lastLoadAtRef.current < MIN_GAP_MS) return;
      void loadQueues();
    };
    const intervalId = setInterval(refreshIfVisible, POLL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') refreshIfVisible();
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      mountedRef.current = false;
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [loadQueues]);

  const refresh = useCallback(() => loadQueues(), [loadQueues]);

  return {
    pendingGarages,
    garagePaymentRequests,
    garagesHasMore,
    garagePaymentRequestsHasMore,
    isLoading,
    error,
    refresh,
  };
}
