/**
 * useGarageSync — coordinator. Split from the original single
 * useGarageSync.ts (F1, pure moves, zero logic edits). One module per
 * cluster:
 *   - adminLists.ts        admin garages/delegates pages + details fetch
 *   - delegateDashboard.ts delegate dashboard poll/pagination
 *   - garageFeed.ts        garage feed listener + initial sync gate
 * The shared allGarages state lives in adminLists (the delegate cluster
 * writes through the setter it exposes). The ownership-change
 * useLayoutEffect stays here and invokes each cluster's reset in the same
 * sequence as the original inline body; the mutations inside each cluster
 * kept their original order (the original interleaved the clusters' ref
 * resets — none of them read each other, so grouping per cluster is
 * behaviorally identical). The return memo keeps the exact original
 * dependency list (destructured values, not the sub-hook return objects,
 * which are rebuilt every render).
 */
import { useLayoutEffect, useMemo, useRef } from 'react';
import { Garage } from '../../types';

import { useAdminLists } from './adminLists';
import { useDelegateDashboard } from './delegateDashboard';
import { useGarageFeed } from './garageFeed';

interface UseGarageSyncProps {
  isSessionReady: boolean;
  isAuthReady: boolean;
  user: any;
  view: string;
  garage: Garage | null;
  setGarage: React.Dispatch<React.SetStateAction<Garage | null>>;
  delegate: any | null;
  setDelegate: (d: any | null) => void;
  selectedGarageForDetails: Garage | null;
  setSelectedGarageForDetails: (g: Garage | null) => void;
  showToast?: (message: string, type?: 'success' | 'error' | 'info') => void;
  // PR-D piggyback: returns the latest entity-doc snapshot captured by
  // useGarageSession's session-guard onSnapshot, or null if no fresh snapshot
  // is available. Used to skip the duplicate delegate doc read on the Worker.
  getLatestEntitySnapshot?: () => { data: Record<string, unknown> | null; receivedAt: number } | null;
  // Audit F-4 (Phase 3b, 2026-11-26): for garage-owner sessions, the feed is
  // the single Firestore listener on garages/{id}. When it receives a fresh
  // (non-cached) snapshot where the doc no longer exists, it calls this
  // callback to trigger the same account-revoked toast + force-logout the
  // session guard used to perform on its own (now-removed) second onSnapshot.
  onAccountRevoked?: () => void;
}

export function useGarageSync({
  isSessionReady,
  isAuthReady,
  user,
  view,
  garage,
  setGarage,
  delegate,
  setDelegate,
  selectedGarageForDetails,
  setSelectedGarageForDetails,
  // setVehicles/setTodayTransactions removed (2026-11-23): the always-on
  // active-vehicles stream was retired. The vehicles/todayTransactions state
  // no longer exists — the RegistrationCard looks up plates server-side
  // (1 read per typed plate) and the reports view manages its own listener.
  // showToast removed (2026-11-15): the only use was the today-transactions
  // listener's error toast, which was removed when the listener became
  // on-demand. The reports view handles its own error toasts now.
  getLatestEntitySnapshot,
  onAccountRevoked,
}: UseGarageSyncProps) {
  // Packages state removed — feature retired by owner.

  // Keep transient garage data tied to the active role/entity (identity),
  // not the shared garage ID and NOT the session-ready phase. The phase
  // prefix used to wipe same-identity data exactly when the claim completed,
  // which also destroyed snapshots that early-attached listeners delivered
  // while the claim was still in flight. Real ownership changes (view,
  // entity, user) still change the key and clear everything below.
  const isAdminView = view === 'admin_dashboard' || view.startsWith('admin_');
  const dataOwnerKey = (view === 'garage'
    ? `garage:${garage?.id ?? ''}:user:${user?.uid ?? ''}`
    : view === 'delegate_dashboard'
      ? `delegate:${delegate?.id ?? ''}:user:${user?.uid ?? ''}`
      : isAdminView
        ? `admin:auth-pin:user:${user?.uid ?? ''}`
        : `view:${view}:user:${user?.uid ?? ''}`);
  const previousDataOwnerKeyRef = useRef(dataOwnerKey);

  const {
    allGarages,
    setAllGarages,
    delegates,
    setDelegates,
    adminGarageHasMore,
    adminDelegateHasMore,
    adminListsLoading,
    adminListsError,
    loadAdminGaragePage,
    loadAdminDelegatePage,
    refreshAdminLists,
    resetForOwnerChange: resetAdminListsForOwnerChange,
  } = useAdminLists({
    isSessionReady,
    isAuthReady,
    user,
    view,
    selectedGarageForDetails,
    setSelectedGarageForDetails,
  });
  const {
    delegatePagination,
    delegateListsLoading,
    delegateListsError,
    delegateDashboardLoading,
    delegateDashboardError,
    retryDelegateDashboard,
    loadMoreDelegateGarages,
    resetForOwnerChange: resetDelegateDashboardForOwnerChange,
  } = useDelegateDashboard({
    isSessionReady,
    isAuthReady,
    user,
    view,
    delegate,
    setDelegate,
    getLatestEntitySnapshot,
    setAllGarages,
  });
  const { isInitialSyncComplete, resetGate } = useGarageFeed({
    isAuthReady,
    view,
    garage,
    setGarage,
    onAccountRevoked,
  });

  // Clear before paint when ownership changes; do not wipe retained data on initial mount.
  useLayoutEffect(() => {
    if (previousDataOwnerKeyRef.current === dataOwnerKey) return;
    previousDataOwnerKeyRef.current = dataOwnerKey;

    // Invalidate old-owner page requests before clearing their visible data. A late
    // response must not repopulate lists or restore cursors for the next protected view.
    resetAdminListsForOwnerChange();
    resetDelegateDashboardForOwnerChange();
    resetGate();
  }, [dataOwnerKey, resetAdminListsForOwnerChange, resetDelegateDashboardForOwnerChange, resetGate]);

  // Subscribe to active vehicles — REMOVED (2026-11-23, owner decision).
  // The always-on stream read EVERY car inside at every login (~1 read per
  // car) plus a read per change, only to feed the retired cars-inside list
  // and the RegistrationCard inside-check — which now does a 1-read server
  // lookup per typed plate (vehicleService.getVehicleDocOnce). A garage with
  // 73 cars inside went from ~73 reads per login to 0; each checkout costs
  // exactly 1 lookup read instead.

  // Subscribe to completed transactions — REMOVED (2026-11-15, owner decision).
  // The always-on Firestore listener cost ~50 reads/garage/day for every
  // garage, even when nobody was looking at the reports page. The reports
  // view now manages its own on-demand listener (started when the user
  // clicks the "load data" button, stopped when they navigate away).
  // (2026-11-23): the now-consumerless todayTransactions global state was
  // removed entirely along with the vehicles state.

  const delegateGarages = useMemo(() => {
    if (!delegate) return [];
    return allGarages.filter(g => g.createdByDelegateId === delegate.id || g.referrerId === delegate.id);
  }, [allGarages, delegate]);

  return useMemo(() => ({
    allGarages,
    setAllGarages,
    delegates,
    setDelegates,
    adminGarageHasMore,
    adminDelegateHasMore,
    adminListsLoading,
    adminListsError,
    loadMoreAdminGarages: () => loadAdminGaragePage(false),
    loadMoreAdminDelegates: () => loadAdminDelegatePage(false),
    refreshAdminLists,
    delegatePagination,
    delegateListsLoading,
    delegateListsError,
    delegateDashboardLoading,
    delegateDashboardError,
    retryDelegateDashboard,
    loadMoreDelegateGarages,
    delegateGarages,
    isInitialSyncComplete,
  // AUDIT F-1b (2026-11-26): the return object is memoized so the hook's host
  // (useGarageApp) can spread it into the memoized GarageDataProvider bucket
  // without busting that memo on every render. Before, every host render
  // produced a new return object → a new context value → unnecessary
  // re-renders of every context consumer.
  }), [allGarages, setAllGarages, delegates, setDelegates, adminGarageHasMore, adminDelegateHasMore,
    adminListsLoading, adminListsError, loadAdminGaragePage, loadAdminDelegatePage,
    refreshAdminLists, delegatePagination, delegateListsLoading,
    delegateListsError, delegateDashboardLoading, delegateDashboardError, retryDelegateDashboard,
    loadMoreDelegateGarages, delegateGarages, isInitialSyncComplete]);
}
