/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { memo, Suspense, useEffect, useRef } from 'react';
import { AdminProvider } from '../../hooks/adminContext';
import { DelayedFallback, ModalSuspenseBackdrop, PageSkeleton } from '../layout/LoadingFallbacks';
import { useSession } from '../../hooks/sessionContext';
import { Garage, Delegate } from '../../types';
import { isLightColor } from '../../utils/colors';
import { useSystemConfig } from '../../hooks/useSystemConfig';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { lazyWithRetry } from '../../utils/lazyWithRetry';
import '../../styles/admin-custom-theme.css';

import { AdminHeader } from './AdminHeader';
import { AdminNavigationAndViews } from './AdminNavigationAndViews';
import { useAdminModals } from '../../hooks/useAdminModals';
import { useAdminGarageLists } from '../../hooks/useAdminGarageLists';
import { useAdminGarageSearch } from '../../hooks/useAdminGarageSearch';
import { useAdminPendingQueues } from '../../hooks/useAdminPendingQueues';
import { useAdminGarageActions } from '../../hooks/useAdminGarageActions';

// PR-G: lazy-load the admin modals so they're code-split into separate
// chunks. These modals are conditionally rendered (showAppearanceModal,
// showAddGarageModal, etc.) — eagerly importing them inflates the admin
// initial bundle with modal code that may never be needed.
const AppearanceSettingsModal = lazyWithRetry(() => import('../modals/AppearanceSettingsModal').then(m => ({ default: m.AppearanceSettingsModal })));
const AdminAddGarageModal = lazyWithRetry(() => import('./AdminAddGarageModal').then(m => ({ default: m.AdminAddGarageModal })));
const ConfirmDialog = lazyWithRetry(() => import('../ui/ConfirmDialog').then(m => ({ default: m.ConfirmDialog })));
// Owner's manual config-cache sync page (perf plan 2026-11-21): opens
// FULLSCREEN over the dashboard from the corner-menu drawer — same pattern
// as the garage reports page. Lazy so its chunk loads only on first open.
const AdminConfigSyncLazy = lazyWithRetry(() => import('./AdminConfigSyncView').then(m => ({ default: m.AdminConfigSyncView })));

interface AdminDashboardProps {
  allGarages: Garage[];
  isLoading: boolean;
  createNewGarage: (e: React.FormEvent<HTMLFormElement>) => Promise<boolean>;
  setView: (view: any) => void;
  setSelectedGarageForDetails: (garage: Garage | null) => void;
  setSelectedDelegateForDetails: (delegate: Delegate | null) => void;
  delegates: Delegate[];
  adminGarageHasMore?: boolean;
  adminDelegateHasMore?: boolean;
  adminListsLoading?: boolean;
  adminListsError?: boolean;
  onLoadMoreAdminGarages?: () => Promise<void>;
  onLoadMoreAdminDelegates?: () => Promise<void>;
  onRefreshAdminLists?: () => Promise<void>;
  showToast?: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export const AdminDashboard = memo(({
  allGarages,
  isLoading,
  createNewGarage,
  setView,
  setSelectedGarageForDetails,
  setSelectedDelegateForDetails,
  delegates,
  adminGarageHasMore = false,
  adminDelegateHasMore = false,
  adminListsLoading = false,
  adminListsError = false,
  onLoadMoreAdminGarages,
  onLoadMoreAdminDelegates,
  onRefreshAdminLists,
  showToast,
}: AdminDashboardProps) => {

  // Session + theme — small UI state that the parent owns. The admin accent
  // color comes from the server config only (the local override key and its
  // unreachable save handler were removed with the dead admin-color wiring).
  const { handleInitiateLogout, handleLogout } = useSession();
  const onLogout = handleInitiateLogout;
  const onImmediateLogout = () => handleLogout(true);
  const systemConfig = useSystemConfig();
  const resolvedAdminColor = systemConfig?.adminColor || '#16A34A';

  // Hamburger menu state — small enough to keep local (just a UI toggle).
  const [showMenu, setShowMenu] = React.useState(false);
  // Config-sync fullscreen page (owner request 2026-11-21): opens from the
  // corner-menu drawer, covers the dashboard like the garage reports page.
  const [isConfigSyncOpen, setIsConfigSyncOpen] = React.useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowMenu(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Extracted Stage 4: modal visibility + form state.
  const {
    showAddGarageModal,
    setShowAddGarageModal,
    showAppearanceSettings,
    setShowAppearanceSettings,
    confirmDialog,
    setConfirmDialog,
    pinInput,
    setPinInput,
    garageForm,
    setGarageForm,
    openAddGarageModal,
  } = useAdminModals();

  // Lock body scroll while the Add Garage modal is open.
  useBodyScrollLock(showAddGarageModal);

  // Extracted Stage 4: tab navigation + garage list pipeline.
  const {
    activeTab,
    setActiveTab,
    adminSearch,
    setAdminSearch,
    approvedGarages,
    pendingGarages: _derivedPendingGarages,
    displayedGarages,
    mainScrollRef,
  } = useAdminGarageLists(allGarages);

  // Phase 3 (owner connected-audit plan): server-authoritative search. While
  // the query is active and the server has answered, its result set replaces
  // the local page-filtered list. Until then (debounce, <2 chars, or failure)
  // the instant local filter over loaded pages stays on screen — progressive,
  // never a blank flash. Failures surface as the amber retry strip.
  const { results: serverSearchResults, searchError: serverSearchError, retry: retryServerSearch } = useAdminGarageSearch(adminSearch);
  const isServerSearchActive = adminSearch.trim().length >= 2;
  const effectiveDisplayedGarages = isServerSearchActive && serverSearchResults !== null
    ? serverSearchResults
    : displayedGarages;

  // Phase 1 fix (owner audit #1 + #2): the Requests view + tab badge now read
  // the Worker's server-authoritative /api/admin/pending-queues endpoint —
  // NEVER the paginated UI list, which silently hides pending garages once
  // the collection passes its first page. Fetch failures surface as the
  // view's explicit error + retry state; they are never silently patched
  // over with the stale derived list. The derived list remains only inside
  // useAdminGarageLists for the garages tab's own rendering.
  const {
    pendingGarages,
    packageRequests,
    garagesHasMore,
    packageRequestsHasMore,
    isLoading: queuesLoading,
    error: queuesError,
    refresh: refreshPendingQueues,
  } = useAdminPendingQueues();

  // Extracted Stage 4: garage lifecycle handlers (approve / reject / add).
  // Depends on the modal-state setters from useAdminModals.
  const {
    handleApproveGarage,
    handleRejectGarage,
    handleAddGarage,
  } = useAdminGarageActions({
    onRefreshAdminLists,
    createNewGarage,
    showToast,
    setConfirmDialog,
    setShowAddGarageModal,
  });

  return (
    <div
      className={`admin-custom-theme h-screen h-[100dvh] w-full bg-[#faf9f6] dark:bg-slate-950 font-sans relative text-slate-900 dark:text-slate-100 overflow-hidden flex flex-col`}
      dir="rtl"
      style={{ '--admin-color': resolvedAdminColor, '--admin-color-text': isLightColor(resolvedAdminColor) ? '#0f172a' : '#ffffff' } as React.CSSProperties}
    >
      
      {/* Header */}
      <AdminHeader
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        showMenu={showMenu}
        setShowMenu={setShowMenu}
        onOpenAppearanceSettings={() => setShowAppearanceSettings(true)}
        onOpenConfigSync={() => setIsConfigSyncOpen(true)}
        onLogout={onLogout}
        menuRef={menuRef}
      />

      {/* Main Workspace Body */}
      <main 
        ref={mainScrollRef} 
        className={`max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-4 pb-8 flex-1 w-full ${showAddGarageModal ? 'overflow-hidden' : 'overflow-y-auto'}`}
      >
        <AdminProvider value={{
          adminGarageHasMore,
          adminDelegateHasMore,
          adminListsLoading,
          adminListsError,
          onLoadMoreAdminGarages: onLoadMoreAdminGarages ?? (() => Promise.resolve()),
          onLoadMoreAdminDelegates: onLoadMoreAdminDelegates ?? (() => Promise.resolve()),
          onRefreshAdminLists: onRefreshAdminLists ?? (() => Promise.resolve()),
          setSelectedGarageForDetails,
          setSelectedDelegateForDetails,
        }}>
        <AdminNavigationAndViews
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          delegates={delegates}
          pendingGarages={pendingGarages}
          packageRequests={packageRequests}
          queuesLoading={queuesLoading}
          queuesError={queuesError}
          queuesTruncated={garagesHasMore || packageRequestsHasMore}
          onRetryQueues={refreshPendingQueues}
          approvedGarages={approvedGarages}
          displayedGarages={effectiveDisplayedGarages}
          serverSearchError={serverSearchError}
          onRetryServerSearch={retryServerSearch}
          adminSearch={adminSearch}
          setAdminSearch={setAdminSearch}
          onSelectGarage={(g) => {
            setSelectedGarageForDetails(g);
            setView('admin_garage_details');
          }}
          onSelectDelegate={(d) => {
            setSelectedDelegateForDetails(d);
            setView('admin_delegate_details');
          }}
          onOpenAddGarage={openAddGarageModal}
          handleApproveGarage={handleApproveGarage}
          handleRejectGarage={handleRejectGarage}
          showToast={showToast}
          onLogout={onLogout}
          onImmediateLogout={onImmediateLogout}
        />
        </AdminProvider>
      </main>

      {/* PR-G: lazy-loaded modals wrapped in Suspense.
          UX-C: AdminAddGarageModal/ConfirmDialog render unconditionally
          (isOpen prop) — this boundary silently pre-warms their chunks at
          dashboard mount, so it keeps fallback={null} (a visible backdrop
          would flash on every admin dashboard open). The conditional
          AppearanceSettingsModal gets its own boundary with a real backdrop
          so its first-ever tap is never a dead tap. */}
      <Suspense fallback={null}>
      {/* Add Garage Modal */}
      <AdminAddGarageModal
        isOpen={showAddGarageModal}
        onClose={() => setShowAddGarageModal(false)}
        garageForm={garageForm}
        setGarageForm={setGarageForm}
        pinInput={pinInput}
        setPinInput={setPinInput}
        allGarages={allGarages}
        isLoading={isLoading}
        onSubmit={handleAddGarage}
      />

      {/* Custom Confirmation Dialog */}
      <ConfirmDialog
        isOpen={confirmDialog.isOpen}
        title={confirmDialog.title}
        message={confirmDialog.message}
        onConfirm={confirmDialog.onConfirm}
        onCancel={() => {
          confirmDialog.onCancel?.();
          setConfirmDialog(prev => ({ ...prev, isOpen: false }));
        }}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
        tone={confirmDialog.type}
      />
      </Suspense>

      {/* Appearance Settings Modal — conditional, so a real backdrop is safe */}
      {showAppearanceSettings && (
        <Suspense fallback={<DelayedFallback><ModalSuspenseBackdrop /></DelayedFallback>}>
          <AppearanceSettingsModal
            onClose={() => setShowAppearanceSettings(false)}
          />
        </Suspense>
      )}

      {/* Config Sync fullscreen page (owner request 2026-11-21) — mirrors
          GarageDashboardOverlays' reports mount: conditional lazy mount with
          a page skeleton while the chunk warms. */}
      {isConfigSyncOpen && (
        <Suspense fallback={<DelayedFallback><PageSkeleton /></DelayedFallback>}>
          <AdminConfigSyncLazy onBack={() => setIsConfigSyncOpen(false)} />
        </Suspense>
      )}
    </div>
  );
});
