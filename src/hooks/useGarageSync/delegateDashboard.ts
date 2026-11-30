/**
 * Delegate dashboard state + poller — the dashboard load/poll effect
 * (visibility-aware, generation-guarded), section pagination, and retry.
 * The shared allGarages state stays owned by the admin-lists cluster; its
 * setter is passed in. Split from the original useGarageSync.ts (F1, pure
 * moves — same state lifecycle: this sub-hook mounts unconditionally).
 */
import { useState, useRef, useCallback, useEffect } from 'react';
import { Garage } from '../../types';
import { delegateService } from '../../services';

interface UseDelegateDashboardProps {
  isSessionReady: boolean;
  isAuthReady: boolean;
  user: any;
  view: string;
  delegate: any | null;
  setDelegate: (d: any | null) => void;
  // PR-D piggyback: returns the latest entity-doc snapshot captured by
  // useGarageSession's session-guard onSnapshot, or null if no fresh snapshot
  // is available. Used to skip the duplicate delegate doc read on the Worker.
  getLatestEntitySnapshot?: () => { data: Record<string, unknown> | null; receivedAt: number } | null;
  setAllGarages: React.Dispatch<React.SetStateAction<Garage[]>>;
}

export function useDelegateDashboard({
  isSessionReady,
  isAuthReady,
  user,
  view,
  delegate,
  setDelegate,
  getLatestEntitySnapshot,
  setAllGarages,
}: UseDelegateDashboardProps) {
  const [delegatePagination, setDelegatePagination] = useState({
    createdGarages: { hasMore: false, nextCursor: null as string | null },
    referredGarages: { hasMore: false, nextCursor: null as string | null },
  });
  const [delegateListsLoading, setDelegateListsLoading] = useState(false);
  const [delegateListsError, setDelegateListsError] = useState(false);
  const [delegateDashboardLoading, setDelegateDashboardLoading] = useState(
    isSessionReady && isAuthReady && view === 'delegate_dashboard' && Boolean(delegate?.id && user?.uid)
  );
  const [delegateDashboardError, setDelegateDashboardError] = useState(false);
  const [delegateDashboardRetryVersion, setDelegateDashboardRetryVersion] = useState(0);
  const delegatePageLoadingRef = useRef<Record<'createdGarages' | 'referredGarages', boolean>>({ createdGarages: false, referredGarages: false });
  const delegateDashboardOwnerRef = useRef<string | undefined>(undefined);
  const delegateDashboardLoadedOwnerRef = useRef<string | undefined>(undefined);
  const delegateDashboardGenerationRef = useRef(0);

  const delegateId = delegate?.id;
  const delegateUserId = user?.uid;
  const retryDelegateDashboard = useCallback(() => {
    setDelegateDashboardRetryVersion((version) => version + 1);
  }, []);
  useEffect(() => {
    if (!isSessionReady || !isAuthReady || !delegateUserId || !delegateId || view !== 'delegate_dashboard') return;

    const isNewDelegate = delegateDashboardOwnerRef.current !== delegateId;
    if (isNewDelegate) {
      delegateDashboardOwnerRef.current = delegateId;
      delegateDashboardLoadedOwnerRef.current = undefined;
      setAllGarages([]);
      setDelegatePagination({
        createdGarages: { hasMore: false, nextCursor: null },
        referredGarages: { hasMore: false, nextCursor: null },
      });
    }

    if (delegateDashboardLoadedOwnerRef.current !== delegateId) {
      setDelegateDashboardLoading(true);
      setDelegateDashboardError(false);
    }

    let cancelled = false;
    let dashboardRequestInFlight = false;
    const requestGeneration = ++delegateDashboardGenerationRef.current;

    // A previous delegate's pagination request must not leave the new dashboard
    // permanently marked as loading after a role/account switch. Avoid a redundant
    // state update on initial load; it can restart effects whose caller props are unstable.
    const hadPendingDelegatePage = Object.values(delegatePageLoadingRef.current).some(Boolean);
    delegatePageLoadingRef.current = { createdGarages: false, referredGarages: false };
    if (hadPendingDelegatePage) setDelegateListsLoading(false);

    const loadDashboard = async () => {
      // Polls are best-effort refreshes. Never let a slow request overlap the next
      // interval and then apply its older snapshot after a newer one.
      if (dashboardRequestInFlight) return;
      dashboardRequestInFlight = true;
      try {
        // PR-D piggyback: if useGarageSession's session-guard onSnapshot has a
        // fresh delegate doc snapshot (≤10s old), pass includeDelegate=false so
        // the Worker skips the duplicate delegate doc read. We use the snapshot
        // for setDelegate() instead of the HTTP response's delegate field.
        const SNAPSHOT_FRESH_MS = 10_000;
        const latestSnapshot = getLatestEntitySnapshot?.();
        const snapshotIsFresh = Boolean(
          latestSnapshot
          && (Date.now() - latestSnapshot.receivedAt) < SNAPSHOT_FRESH_MS
          && latestSnapshot.data
        );
        // Only thread the options bag when piggybacking — keeps the no-piggyback
        // call signature identical to the pre-piggyback shape (`(delegateId)`) so
        // existing call-count and arg assertions stay valid.
        const data = snapshotIsFresh
          ? await delegateService.getDashboardData(delegateId, { includeDelegate: false })
          : await delegateService.getDashboardData(delegateId);
        if (
          cancelled ||
          delegateDashboardGenerationRef.current !== requestGeneration ||
          delegateDashboardOwnerRef.current !== delegateId
        ) return;
        // Use the cached snapshot for setDelegate when the Worker omitted it.
        // The snapshot data includes activeSessionIds (used by session-guard);
        // it is the canonical delegate doc state.
        const effectiveDelegate = data.delegate ?? (snapshotIsFresh && latestSnapshot?.data
          ? { id: delegateId, ...latestSnapshot.data }
          : null);
        if (effectiveDelegate) setDelegate(effectiveDelegate);
        setDelegateDashboardLoading(false);
        setDelegateDashboardError(false);
        if (delegateDashboardLoadedOwnerRef.current !== delegateId) {
          delegateDashboardLoadedOwnerRef.current = delegateId;
          setAllGarages(data.garages as Garage[]);
          setDelegatePagination(data.pagination || {
            createdGarages: { hasMore: false, nextCursor: null },
            referredGarages: { hasMore: false, nextCursor: null },
          });
        } else {
          setAllGarages((previous) => Array.from(new Map([...previous, ...(data.garages as Garage[])].map((garage) => [garage.id, garage])).values()));
          // Polling refreshes the first-page snapshot, so its cursors must advance
          // with that snapshot rather than leaving pagination anchored to old data.
          if (data.pagination) setDelegatePagination(data.pagination);
        }
      } catch (err) {
        if (!cancelled && delegateDashboardGenerationRef.current === requestGeneration) {
          console.error('[useGarageSync] Failed to load delegate dashboard:', err);
          if (delegateDashboardLoadedOwnerRef.current !== delegateId) {
            setDelegateDashboardError(true);
          }
        }
      } finally {
        if (
          !cancelled &&
          delegateDashboardGenerationRef.current === requestGeneration &&
          delegateDashboardLoadedOwnerRef.current !== delegateId
        ) {
          setDelegateDashboardLoading(false);
        }
        dashboardRequestInFlight = false;
      }
    };

    void loadDashboard();
    // Delegates do not need second-by-second numbers. Every refresh reads a page
    // of garages (the delegate doc is now piggybacked on the session-guard
    // onSnapshot when fresh — see loadDashboard above), so poll slowly and only
    // while the tab is visible. Cadence extended from 120s → 180s per
    // supervisor instruction "30s polls → piggyback or 90s" (no new listener).
    const DASHBOARD_REFRESH_MS = 180_000;
    const DASHBOARD_MIN_GAP_MS = 60_000;
    let lastDashboardLoadAt = Date.now();
    const refreshIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (Date.now() - lastDashboardLoadAt < DASHBOARD_MIN_GAP_MS) return;
      lastDashboardLoadAt = Date.now();
      void loadDashboard();
    };
    const refresh = window.setInterval(refreshIfVisible, DASHBOARD_REFRESH_MS);
    document.addEventListener('visibilitychange', refreshIfVisible);
    return () => {
      cancelled = true;
      if (delegateDashboardGenerationRef.current === requestGeneration) {
        delegateDashboardGenerationRef.current += 1;
      }
      window.clearInterval(refresh);
      document.removeEventListener('visibilitychange', refreshIfVisible);
    };
  }, [isSessionReady, isAuthReady, delegateUserId, delegateId, view, delegateDashboardRetryVersion]);

  const loadMoreDelegateSection = useCallback(async (
    section: 'createdGarages' | 'referredGarages',
    requestGeneration: number
  ) => {
    const page = delegatePagination[section];
    if (
      !delegateId ||
      requestGeneration !== delegateDashboardGenerationRef.current ||
      delegateDashboardOwnerRef.current !== delegateId ||
      !page.hasMore ||
      !page.nextCursor ||
      delegatePageLoadingRef.current[section]
    ) return;
    delegatePageLoadingRef.current[section] = true;
    setDelegateListsLoading(true);
    try {
      const nextPage = await delegateService.getDashboardDataPage(delegateId, section, page.nextCursor);
      if (
        requestGeneration !== delegateDashboardGenerationRef.current ||
        delegateDashboardOwnerRef.current !== delegateId
      ) return;
      setAllGarages((previous) => Array.from(new Map([...previous, ...nextPage.garages].map((garage) => [garage.id, garage])).values()));
      setDelegatePagination((previous) => ({ ...previous, [section]: { hasMore: nextPage.hasMore, nextCursor: nextPage.nextCursor } }));
    } catch (error) {
      if (requestGeneration === delegateDashboardGenerationRef.current) {
        console.error(`[useGarageSync] Failed to load delegate ${section} page:`, error);
        setDelegateListsError(true);
      }
    } finally {
      if (requestGeneration === delegateDashboardGenerationRef.current) {
        delegatePageLoadingRef.current[section] = false;
        setDelegateListsLoading(Object.values(delegatePageLoadingRef.current).some(Boolean));
      }
    }
  }, [delegateId, delegatePagination]);

  const loadMoreDelegateGarages = useCallback(async () => {
    const requestGeneration = delegateDashboardGenerationRef.current;
    setDelegateListsError(false);
    await loadMoreDelegateSection('createdGarages', requestGeneration);
    await loadMoreDelegateSection('referredGarages', requestGeneration);
  }, [loadMoreDelegateSection]);

  // Ownership-change reset (F1 split): this is the delegate half of the
  // coordinator's dataOwnerKey useLayoutEffect body — same mutations, same
  // order, moved verbatim so the coordinator can invoke it per cluster.
  const resetForOwnerChange = useCallback(() => {
    delegateDashboardGenerationRef.current += 1;
    delegateDashboardOwnerRef.current = undefined;
    delegateDashboardLoadedOwnerRef.current = undefined;
    delegatePageLoadingRef.current = { createdGarages: false, referredGarages: false };

    setDelegatePagination({
      createdGarages: { hasMore: false, nextCursor: null },
      referredGarages: { hasMore: false, nextCursor: null },
    });
    setDelegateListsLoading(false);
    setDelegateListsError(false);
    setDelegateDashboardLoading(
      isSessionReady && isAuthReady && view === 'delegate_dashboard' && Boolean(delegate?.id && user?.uid)
    );
    setDelegateDashboardError(false);
  }, [isSessionReady, isAuthReady, view, delegate?.id, user?.uid]);

  return {
    delegatePagination,
    delegateListsLoading,
    delegateListsError,
    delegateDashboardLoading,
    delegateDashboardError,
    retryDelegateDashboard,
    loadMoreDelegateGarages,
    resetForOwnerChange,
  };
}
