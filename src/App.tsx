/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, Suspense } from 'react';
import { useSystemConfig } from './hooks/useSystemConfig';
import { ErrorBoundary } from './components/layout/ErrorBoundary';
import { LandscapeMobileView } from './components/layout/LandscapeMobileView';
import { OfflineView } from './components/layout/OfflineView';
import { logDiagnostic } from './utils/authDiagnosticLogger';
import { useGarageApp } from './hooks/useGarageApp';
import { useBackTrapping } from './hooks/useBackTrapping';
import { useBackHandler } from './hooks/backHandler';
import { VehicleOpsProvider } from './hooks/vehicleOpsContext';
import { SessionProvider } from './hooks/sessionContext';
import { NavigationUiProvider } from './hooks/navigationUiContext';
import { GarageDataProvider } from './hooks/garageDataContext';
import { AdminMutationsProvider } from './hooks/adminMutationsContext';
import { shouldWaitForSessionReady } from './utils/authViewGuard';
import { DelayedFallback, PageSkeleton } from './components/layout/LoadingFallbacks';
import { FullScreenStatus } from './components/layout/FullScreenStatus';
import { AppRoutes } from './components/app/AppRoutes';
import { AppOverlays } from './components/app/AppOverlays';
import { useTheme } from './utils/ThemeContext';
import { isLocalFirstEnabled, isPrepaidGarage } from './offline/flag';

export default function App() {
  const app = useGarageApp();
  const { session, navigationUi, garageData, vehicleOperations, adminManagement } = app;
  const { isAuthReady, isSessionReady, isLoggingOut, showLogoutConfirm, setShowLogoutConfirm } = session;
  const { view, setView, showOfflineScreen, isLandscapeMobile, showSubscribers, setShowSubscribers, showDeleteConfirm, setShowDeleteConfirm, setSelectedGarageForDetails, setSelectedDelegateForDetails } = navigationUi;
  const { garage } = garageData;
  const { showSubscriberWarning, setShowSubscriberWarning, setSubscriberWarningPlate } = vehicleOperations;

  // Force light theme when the garage view is active — garage owners always
  // see the light/day theme for maximum clarity, regardless of their phone's
  // dark mode setting. Admin and delegate views keep their normal theme.
  const { forceLight } = useTheme();
  useEffect(() => {
    forceLight(view === 'garage');
  }, [view, forceLight]);

  const systemConfig = useSystemConfig();
  const adminColor = systemConfig?.adminColor || '#16A34A';
  const activeColor = (view && (view.startsWith('admin_') || view === 'admin_dashboard')) ? adminColor : (garage?.shimmerColor || '#16A34A');

  // Audit F-8 (Phase 3, 2026-11-26): the duplicate 4-branch view guard that
  // lived here was deleted. The single source of truth is the router's copy in
  // AppRoutes.tsx (useEffect ~L40), which runs on the same deps and is
  // co-located with the view rendering it protects. Two copies invited the
  // exact drift that produced the refresh→login regression class — a new view
  // guarded in one file but not the other stranded the user on a blank screen.

  // UX-C soft loading: the FIRST gate of a page load renders immediately so
  // the handoff from main.tsx's BootSplash stays seamless. Any gate that
  // appears AFTER real content was on screen (view switches, session
  // re-claims) waits 250ms first — fast transitions then swap content with
  // no loading flash at all, slow ones still get the full sync screen.
  const waitingForInitialSyncEarly = view === 'garage' && !garageData.isInitialSyncComplete;
  const isGateActive = !isAuthReady || shouldWaitForSessionReady(view, isSessionReady) || waitingForInitialSyncEarly;
  const hasRenderedContentRef = useRef(false);
  useEffect(() => {
    if (!isGateActive) hasRenderedContentRef.current = true;
  }, [isGateActive]);

  // ── Back-handler registrations ──────────────────────────────────────
  // Each App-level modal registers itself via useBackHandler. When the phone
  // back button is pressed, the stack is popped top-to-bottom — the topmost
  // (most recently opened) modal closes first. No props, no refs, no drilling.
  useBackHandler(() => { setShowLogoutConfirm(false); return true; }, showLogoutConfirm);
  useBackHandler(() => { setShowDeleteConfirm(false); return true; }, showDeleteConfirm);
  useBackHandler(() => { setShowSubscriberWarning(false); setSubscriberWarningPlate(''); return true; }, showSubscriberWarning);
  useBackHandler(() => { setShowSubscribers(false); return true; }, showSubscribers);
  // Admin sub-pages: back returns to admin dashboard.
  useBackHandler(() => { setView('admin_dashboard'); setSelectedGarageForDetails(null); return true; }, view === 'admin_garage_details');
  useBackHandler(() => { setView('admin_dashboard'); setSelectedDelegateForDetails(null); return true; }, view === 'admin_delegate_details');

  useBackTrapping({
    view,
    setView,
    showLogoutConfirm,
    setShowLogoutConfirm,
    setSelectedGarageForDetails,
    setSelectedDelegateForDetails,
  });

  // Audit F-17 (Phase 4a, 2026-11-26): the logout and gate screens now use
  // the shared FullScreenStatus component. The inline copies were byte-identical
  // to main.tsx's BootSplash — one component replaces all three.
  if (isLoggingOut) return <FullScreenStatus label="جاري الخروج..." />;
  if (isLandscapeMobile) return <LandscapeMobileView garage={view === 'garage' ? garage : null} />;
  // Local-first garages (credit garages, Phase 4b) keep WORKING offline —
  // the notebook answers check-in/out/delete from the phone, so the
  // full-screen "no internet" guide must never replace the app for them.
  // It still shows for login screens, admin/delegate, and any garage not
  // running local-first. The check-out of cars already inside is the
  // operation this protects — it is exactly what a garage needs when the
  // internet dies mid-day.
  const offlineBlockable = !(view === 'garage' && isLocalFirstEnabled() && isPrepaidGarage(garage));
  if (showOfflineScreen && offlineBlockable) return <OfflineView />;
  // Initial-sync gate (fixes the reopen-refresh race): for the garage view
  // only, keep the loading screen up until both Firestore listeners have
  // delivered their first fresh (non-cached) snapshot, OR the 10s safety
  // timeout in useGarageSync fires. This prevents the user from starting a
  // check-in/out during the brief window where stale cached snapshots could
  // clobber optimistic UI writes. Admin/delegate views are not gated — they
  // use different listeners and were never affected by the race.
  if (isGateActive) {
    logDiagnostic(!isAuthReady ? 'APP_WAITING_FOR_AUTH_READY' : (waitingForInitialSyncEarly ? 'APP_WAITING_FOR_INITIAL_SYNC' : 'APP_WAITING_FOR_SESSION_READY'), { isAuthReady, isSessionReady, view, isInitialSyncComplete: garageData.isInitialSyncComplete });
    const gateScreen = <FullScreenStatus label="جاري التحميل..." />;
    return hasRenderedContentRef.current ? <DelayedFallback>{gateScreen}</DelayedFallback> : gateScreen;
  }

  const isLoggedIn = Boolean(view && view !== 'login');
  return <div className={`w-full h-full bg-[#faf9f6] dark:bg-transparent ${isLoggedIn ? 'theme-logged-in' : ''}`} style={{ '--theme-accent-color': activeColor } as React.CSSProperties}>
    <SessionProvider value={session}>
    <NavigationUiProvider value={navigationUi}>
    <GarageDataProvider value={garageData}>
    <AdminMutationsProvider value={adminManagement}>
    <VehicleOpsProvider value={vehicleOperations}>
    <ErrorBoundary>
      <AppOverlays />
      <Suspense fallback={<DelayedFallback><PageSkeleton /></DelayedFallback>}>
        <AppRoutes />
      </Suspense>
    </ErrorBoundary>
    </VehicleOpsProvider>
    </AdminMutationsProvider>
    </GarageDataProvider>
    </NavigationUiProvider>
    </SessionProvider>
  </div>;
}
