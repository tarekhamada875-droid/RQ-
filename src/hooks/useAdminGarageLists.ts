import { useState, useEffect, useMemo, useRef } from 'react';
import type { Garage } from '../types';
import { normalizeArabicSearch, normalizeDigits } from '../utils/plates';
import { sortGaragesNewestFirst } from '../utils/dates';
import { APP_ADMIN_TAB_STORAGE_KEY } from '../utils/storageKeys';
import { useLocalStorageState } from './useLocalStorage';
import { useBackHandler } from './backHandler';

/**
 * useAdminGarageLists
 *
 * Owns the admin dashboard's tab navigation + garage search/filter pipeline.
 *
 * Responsibilities:
 *   - activeTab state (persisted to localStorage) + legacy-tab migration
 *     effect (older browser storage may point at a value that no longer
 *     names a live tab — it is normalized to the garages home on mount).
 *   - adminSearch state (keystrokes from AdminHeader's search field).
 *   - Pre-normalized search index (searchableGarages) — built once when
 *     the garage list changes, not on every keystroke.
 *   - approvedGarages, displayedGarages — derived lists.
 *   - mainScrollRef + scroll-to-top-on-tab-change effect.
 *   - One useBackHandler entry: pressing back from any tab returns to that
 *     tab's parent per adminTabs.ts (sub-tabs → settings hub, top tabs →
 *     the garages home).
 *
 * Extracted Stage 4 of the structural refactor. Previously these
 * 5 useState + 4 useMemo + 2 useEffect + 1 useBackHandler lived inline
 * in AdminDashboard.tsx.
 */

import { LIVE_ADMIN_TABS, parentTabOf, type AdminTab } from '../components/admin/adminTabs';

interface UseAdminGarageListsResult {
  activeTab: AdminTab;
  setActiveTab: (tab: AdminTab) => void;
  adminSearch: string;
  setAdminSearch: (tab: string) => void;
  approvedGarages: Garage[];
  displayedGarages: Garage[];
  mainScrollRef: React.RefObject<HTMLElement | null>;
}

export function useAdminGarageLists(allGarages: Garage[]): UseAdminGarageListsResult {
  const [activeTab, setActiveTab] = useLocalStorageState<AdminTab>(APP_ADMIN_TAB_STORAGE_KEY, 'garages');
  const [adminSearch, setAdminSearch] = useState<string>('');

  // One guard for stale saved tabs: a value that no longer names a live tab
  // (old browsers' localStorage) lands on the garages home instead of
  // rendering a blank screen.
  useEffect(() => {
    if (!LIVE_ADMIN_TABS.has(activeTab)) setActiveTab('garages');
  }, [activeTab, setActiveTab]);

  // Back from any tab goes to that tab's parent (adminTabs.ts is the map).
  useBackHandler(
    () => { setActiveTab(parentTabOf(activeTab)); return true; },
    activeTab !== 'garages' && parentTabOf(activeTab) !== 'garages',
  );

  const mainScrollRef = useRef<HTMLElement>(null);

  // Reset scroll position when the tab changes.
  useEffect(() => {
    if (mainScrollRef.current) {
      mainScrollRef.current.scrollTop = 0;
    }
  }, [activeTab]);

  const approvedGarages = useMemo(
    () => sortGaragesNewestFirst(allGarages.filter(g => g.status !== 'pending')),
    [allGarages],
  );

  // Pre-normalize search fields once when the garage list changes, not on
  // every keystroke. Filters out pending garages (never searchable) so the
  // search loop below only touches approved rows.
  const searchableGarages = useMemo(() => {
    return allGarages
      .filter(garage => garage && garage.status !== 'pending')
      .map(garage => ({
        garage,
        normalizedName: normalizeArabicSearch(garage.name || ''),
        rawPhone: garage.phone || '',
        normalizedPhone: normalizeDigits(garage.phone || ''),
      }));
  }, [allGarages]);

  const displayedGarages = useMemo(() => {
    const rawSearch = adminSearch.trim();
    if (!rawSearch) return approvedGarages;

    const q = normalizeArabicSearch(rawSearch);
    const digitQuery = normalizeDigits(rawSearch);

    const filtered = searchableGarages
      .filter(({ normalizedName, rawPhone, normalizedPhone }) => {
        const phoneMatch = rawPhone.includes(rawSearch) || (digitQuery ? normalizedPhone.includes(digitQuery) : false);
        return normalizedName.includes(q) || phoneMatch;
      })
      .map(({ garage }) => garage);

    return sortGaragesNewestFirst(filtered);
  }, [searchableGarages, approvedGarages, adminSearch]);

  return {
    activeTab,
    setActiveTab,
    adminSearch,
    setAdminSearch,
    approvedGarages,
    displayedGarages,
    mainScrollRef,
  };
}
