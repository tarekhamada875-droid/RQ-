/**
 * Admin list state + loaders — paginated admin garages/delegates lists, the
 * session-gated trigger effect, and the admin garage-details fetch. Split
 * from the original useGarageSync.ts (F1, pure moves — same state lifecycle:
 * this sub-hook mounts unconditionally next to its coordinator).
 */
import { useState, useRef, useCallback, useEffect } from 'react';
import { Garage } from '../../types';
import type { DeviceSessionUser } from '../../services/deviceSession';
import { delegateService, garageService } from '../../services';

interface UseAdminListsProps {
  isSessionReady: boolean;
  isAuthReady: boolean;
  user: DeviceSessionUser | null;
  view: string;
  selectedGarageForDetails: Garage | null;
  setSelectedGarageForDetails: (g: Garage | null) => void;
}

export function useAdminLists({
  isSessionReady,
  isAuthReady,
  user,
  view,
  selectedGarageForDetails,
  setSelectedGarageForDetails,
}: UseAdminListsProps) {
  const [allGarages, setAllGarages] = useState<Garage[]>([]);
  const [delegates, setDelegates] = useState<any[]>([]);
  const [adminGarageHasMore, setAdminGarageHasMore] = useState(false);
  const [adminDelegateHasMore, setAdminDelegateHasMore] = useState(false);
  const [adminListsLoading, setAdminListsLoading] = useState(false);
  const [adminListsError, setAdminListsError] = useState(false);
  const adminGarageCursorRef = useRef<string | null>(null);
  const adminDelegateCursorRef = useRef<string | null>(null);
  const adminGarageLoadingRef = useRef(false);
  const adminDelegateLoadingRef = useRef(false);
  const adminGarageRequestVersionRef = useRef(0);
  const adminDelegateRequestVersionRef = useRef(0);
  const adminListsLoadedRef = useRef(false);

  const loadAdminGaragePage = useCallback(async (reset = false) => {
    if ((!reset && adminGarageLoadingRef.current) || (!reset && !adminGarageHasMore)) return;
    const requestVersion = reset
      ? ++adminGarageRequestVersionRef.current
      : adminGarageRequestVersionRef.current;
    adminGarageLoadingRef.current = true;
    setAdminListsLoading(true);
    if (reset) setAdminListsError(false);
    try {
      const page = await garageService.getAdminGaragesPage(50, reset ? null : adminGarageCursorRef.current);
      if (requestVersion !== adminGarageRequestVersionRef.current) return;
      setAllGarages((previous) => {
        const rows = reset ? page.garages : [...previous, ...page.garages];
        return Array.from(new Map(rows.map((garage) => [garage.id, garage])).values());
      });
      adminGarageCursorRef.current = page.lastDoc;
      setAdminGarageHasMore(page.hasMore);
    } catch (error) {
      if (requestVersion !== adminGarageRequestVersionRef.current) return;
      console.error('Failed to load admin garage page:', error);
      setAdminListsError(true);
    } finally {
      if (requestVersion === adminGarageRequestVersionRef.current) {
        adminGarageLoadingRef.current = false;
        setAdminListsLoading(adminDelegateLoadingRef.current);
      }
    }
  }, [adminGarageHasMore]);

  const loadAdminDelegatePage = useCallback(async (reset = false) => {
    if ((!reset && adminDelegateLoadingRef.current) || (!reset && !adminDelegateHasMore)) return;
    const requestVersion = reset
      ? ++adminDelegateRequestVersionRef.current
      : adminDelegateRequestVersionRef.current;
    adminDelegateLoadingRef.current = true;
    setAdminListsLoading(true);
    if (reset) setAdminListsError(false);
    try {
      const page = await delegateService.getAdminDelegatesPage(50, reset ? null : adminDelegateCursorRef.current);
      if (requestVersion !== adminDelegateRequestVersionRef.current) return;
      setDelegates((previous) => {
        const rows = reset ? page.delegates : [...previous, ...page.delegates];
        return Array.from(new Map(rows.map((delegate) => [delegate.id, delegate])).values());
      });
      adminDelegateCursorRef.current = page.lastDoc;
      setAdminDelegateHasMore(page.hasMore);
    } catch (error) {
      if (requestVersion !== adminDelegateRequestVersionRef.current) return;
      console.error('Failed to load admin delegate page:', error);
      setAdminListsError(true);
    } finally {
      if (requestVersion === adminDelegateRequestVersionRef.current) {
        adminDelegateLoadingRef.current = false;
        setAdminListsLoading(adminGarageLoadingRef.current);
      }
    }
  }, [adminDelegateHasMore]);

  const refreshAdminLists = useCallback(async () => {
    // A reset must supersede any older page request, even when that request
    // is still in flight. The request-version guards prevent late pages from
    // restoring stale rows or cursors after a successful mutation.
    adminListsLoadedRef.current = true;
    adminGarageCursorRef.current = null;
    adminDelegateCursorRef.current = null;
    setAdminGarageHasMore(false);
    setAdminDelegateHasMore(false);
    await Promise.all([loadAdminGaragePage(true), loadAdminDelegatePage(true)]);
  }, [loadAdminDelegatePage, loadAdminGaragePage]);

  // Ownership-change reset (F1 split): this is the admin half of the
  // coordinator's dataOwnerKey useLayoutEffect body — same mutations, same
  // order, moved verbatim so the coordinator can invoke it per cluster.
  const resetForOwnerChange = useCallback(() => {
    adminGarageRequestVersionRef.current += 1;
    adminDelegateRequestVersionRef.current += 1;
    adminGarageCursorRef.current = null;
    adminDelegateCursorRef.current = null;
    adminGarageLoadingRef.current = false;
    adminDelegateLoadingRef.current = false;
    adminListsLoadedRef.current = false;

    setAllGarages([]);
    setDelegates([]);
    setAdminGarageHasMore(false);
    setAdminDelegateHasMore(false);
    setAdminListsLoading(false);
    setAdminListsError(false);
  }, []);

  // Sync bounded admin collections. Detail pages retain their own selected-document reads.
  // (Admin list loading stays gated on the server session claim — these are
  // Worker API calls that need the claimed session, unlike the garage-view
  // Firestore listeners below which only need a valid garage_sessions doc.)
  useEffect(() => {
    if (!isSessionReady || !isAuthReady || !user) return;

    if ((view === 'admin_dashboard' || view === 'admin_garage_details' || view === 'admin_delegate_details') && !adminListsLoadedRef.current) {
      void refreshAdminLists();
    }
  }, [isSessionReady, isAuthReady, user, view, refreshAdminLists]);

  // Load Admin specific garage details once
  useEffect(() => {
    if (!isSessionReady || !isAuthReady || !user || view !== 'admin_garage_details' || !selectedGarageForDetails?.id) return;

    const garageId = selectedGarageForDetails.id;
    let cancelled = false;
    const fetchSpecificData = async () => {
      try {
        const garageData = await garageService.getGarageById(garageId);
        if (cancelled) return;
        if (garageData) setSelectedGarageForDetails(garageData);
      } catch (err) {
        console.error('Admin garage details fetch error:', err);
      }
    };

    fetchSpecificData();
    return () => {
      cancelled = true;
    };
  }, [isSessionReady, isAuthReady, user, view, selectedGarageForDetails?.id, setSelectedGarageForDetails]);

  return {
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
    resetForOwnerChange,
  };
}
