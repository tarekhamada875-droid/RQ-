/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useState,
  useEffect,
  useMemo,
  useCallback,
  memo,
} from "react";
import { useBackHandler } from "../../hooks/backHandler";
import { useBackupShareTarget } from "../../hooks/useBackupShareTarget";
import { useGarageInput } from "../../hooks/garageInput";
import { useVehicleOps } from "../../hooks/vehicleOpsContext";
import { ensureDeviceSession, getDeviceSessionUser } from "../../services/deviceSession";
import { RegistrationCard } from "./RegistrationCard";
import { GarageDashboardOverlays } from "./GarageDashboardOverlays";
import { GarageDashboardHeaderAndDrawer } from "./dashboard/GarageDashboardHeaderAndDrawer";
import { GarageSubscriptionCard } from "./dashboard/GarageSubscriptionCard";
import { NotebookHealthBanner } from "./dashboard/NotebookHealthBanner";
import { GarageActiveCountCard } from "./dashboard/GarageActiveCountCard";
import { useGarageDashboardLiveData } from "../../hooks/useGarageDashboardLiveData";
import { useOnlineMoments } from "../../hooks/useOnlineMoments";
import { useNotebookHealth } from "../../hooks/useNotebookHealth";
import { useNotebookInsideCount } from "../../hooks/useNotebookInsideCount";
import { getCairoDateKey } from "../../../shared/domain/cairoDate";
import type { Garage } from "../../types";

type ToastType = 'success' | 'error' | 'info';

interface GarageDashboardViewProps {
  garage: Garage;
  closeKeyboard: () => void;
  onLogout: () => void;
  showToast: (message: string, type?: ToastType) => void;
  showSubscribers: boolean;
  setShowSubscribers: (show: boolean) => void;
}

export const GarageDashboardView = memo((props: GarageDashboardViewProps) => {
  const {
    garage,
    closeKeyboard,
    onLogout,
    showToast,
    showSubscribers,
    setShowSubscribers,
  } = props;

  // Vehicle operations come from VehicleOpsProvider (context, not props)
  const { selectedVehicle, setSelectedVehicle, confirmCheckOut, handleDeleteVehicle, handleCheckIn, isLoading, loadingType, knownInsideVehicles } = useVehicleOps();

  // Input refs + focus state come from GarageInputProvider (context, not props)
  const { plateInputRef, inputRef, isInputFocused, setIsInputFocused } = useGarageInput();

  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const shimmerColor = garage?.shimmerColor || '#16a34a';
  const [isReportsOpen, setIsReportsOpen] = useState(false);
  const [isPackageHistoryOpen, setIsPackageHistoryOpen] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);
  const [isBackupOpen, setIsBackupOpen] = useState(false);
  const [pendingBackupFile, setPendingBackupFile] = useState<File | null>(null);

  // HABIT CHANGE (2026-11-23): the cars-inside list tab was retired. The
  // count card below is display-only — check-in and check-out both happen
  // by TYPING the plate into the registration card (typing a plate that is
  // already inside shows the red "إصدار فاتورة خروج" button). This removes
  // the browse-and-tap flow so attendants build the typing habit.

  // (back handler registrations are below — they need state defined above)

  const [isAuthenticated, setIsAuthenticated] = useState(!!getDeviceSessionUser());

  const garageId = garage?.id;
  // On-demand subscribers listener (2026-11-15): only subscribe when the
  // subscribers view is actually open (showSubscribers === true). Previously
  // this ran for every garage owner with hasMonthlySubscribers — costing
  // ~1 read per subscriber per dashboard mount. Now the listener only
  // starts when the user navigates to the subscribers view.
  const shouldSubscribeToSubscribers = Boolean(
    garage?.hasMonthlySubscribers && showSubscribers,
  );
  const { subscriberPage } = useGarageDashboardLiveData({
    garageId,
    isAuthenticated,
    shouldSubscribeToSubscribers,
  });
  // Use a stable Cairo date key instead of a raw ticking Date object.
  const todayCairoKey = getCairoDateKey(new Date());
  const expiringSubscribersCount = useMemo(() => {
    const todayUtc = Date.parse(`${todayCairoKey}T00:00:00Z`);
    return subscriberPage.subscribers.filter((subscriber) => {
      const endDate = new Date(subscriber.endDate);
      if (!Number.isFinite(endDate.getTime())) return false;

      const endDateKey = getCairoDateKey(endDate);
      const endDateUtc = Date.parse(`${endDateKey}T00:00:00Z`);
      const daysUntilExpiry = (endDateUtc - todayUtc) / (1000 * 60 * 60 * 24);
      return daysUntilExpiry >= 0 && daysUntilExpiry <= 3;
    }).length;
  }, [todayCairoKey, subscriberPage.subscribers]);

  useEffect(() => {
    // Device-session equivalent of the old auth-state listener: resolved as
    // soon as a device session exists (mirrors the app-level gate, which
    // unblocks on bootstrap failure too).
    if (isAuthenticated) return;
    let cancelled = false;
    ensureDeviceSession()
      .catch(() => null)
      .finally(() => {
        if (!cancelled) setIsAuthenticated(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useOnlineMoments(garage);
  const notebookHealth = useNotebookHealth(garage?.id);
  // The counter reads the notebook (the visit truth) while the notebook
  // engine runs; the server field only answers for the legacy flag-off mode.
  const notebookInsideCount = useNotebookInsideCount(garage?.id);

  const isLockedOrSuspended = garage?.isLocked || garage?.isSuspended || false;

  // ── Back-handler registrations ──────────────────────────────────────
  // Each overlay/sub-tab self-registers via useBackHandler. The stack handles
  // priority automatically — the most recently opened overlay is on top.
  useBackHandler(() => { setIsMenuOpen(false); return true; }, isMenuOpen);
  useBackHandler(() => { setShowTermsModal(false); return true; }, showTermsModal);
  useBackHandler(() => { setIsReportsOpen(false); return true; }, isReportsOpen);
  useBackHandler(() => { setIsPackageHistoryOpen(false); return true; }, isPackageHistoryOpen);
  useBackHandler(() => { setIsBackupOpen(false); setPendingBackupFile(null); return true; }, isBackupOpen);

  const handleBackupShareFile = useCallback((file: File) => {
    setPendingBackupFile(file);
    setIsBackupOpen(true);
  }, []);
  useBackupShareTarget(handleBackupShareFile);

  const handleNavigateOverlay = (target: string) => {
    setIsMenuOpen(false);
    setShowSubscribers(target === "subscribers");
    setIsReportsOpen(target === "reports");
    setShowTermsModal(target === "terms");
    setIsPackageHistoryOpen(target === "history");
    setIsBackupOpen(target === "backup");
  };


  // Package model: the garage buys TIME, not credits. The subscription card
  // shows how many days remain; while it is expired the card turns red —
  // check-ins are refused (PACKAGE_EXPIRED) but check-outs always work.

  return (
    <div
      className="h-screen h-[100dvh] bg-[#faf9f6] dark:bg-transparent font-sans w-full flex flex-col items-center overflow-hidden relative screen-arrive"
      dir="rtl"
    >
      {/* Header and Slide-Out Drawer Navigation */}
      <GarageDashboardHeaderAndDrawer
        garage={garage}
        isInputFocused={isInputFocused}
        isMenuOpen={isMenuOpen}
        setIsMenuOpen={setIsMenuOpen}
        expiringSubscribersCount={expiringSubscribersCount}
        onNavigateOverlay={handleNavigateOverlay}
        onLogout={onLogout}
      />

      <main
        className={`max-w-md md:max-w-2xl lg:max-w-3xl xl:max-w-4xl mx-auto p-4 [@media(max-height:500px)]:p-2.5 w-full flex-1 flex flex-col gap-4 md:gap-6 [@media(max-height:500px)]:gap-2.5 overscroll-contain overflow-y-auto arrive-group ${
          isInputFocused ? "gap-3 pt-3 pb-3" : "gap-4"
        }`}
      >
        {!isInputFocused && (
          <>
            <NotebookHealthBanner
              wiped={notebookHealth.wiped}
              persistenceDenied={notebookHealth.persistenceGranted === false}
            />
            <GarageSubscriptionCard
              garage={garage}
              notebookHasProfile={notebookHealth.hasNotebookProfile}
              notebookPackageEndsAt={notebookHealth.notebookPackageEndsAt}
            />
          </>
        )}

        <RegistrationCard
          isInputFocused={isInputFocused}
          setIsInputFocused={setIsInputFocused}
          plateInputRef={plateInputRef}
          garage={garage}
          handleCheckIn={handleCheckIn}
          onConfirmCheckOut={(vehicle) => {
            setSelectedVehicle(vehicle);
            confirmCheckOut(vehicle);
          }}
          onDeleteVehicle={(vehicle) => {
            setSelectedVehicle(vehicle);
            handleDeleteVehicle(vehicle);
          }}
          closeKeyboard={closeKeyboard}
          inputRef={inputRef}
          isLoading={isLoading}
          loadingType={loadingType}
          knownInsideVehicles={knownInsideVehicles}
        />

        {/* Owner request 2026-12-10: the counter is buried and useless while
            a receipt is open — it returns when the receipt closes (or the
            keyboard is up for a fresh entry).
            Owner videos (issue #1148): hiding it by UNMOUNTING made FlipNumber
            replay its mount flip on every return — a grey flash exactly at the
            check-in payoff beat. Visibility-only hiding keeps the digits warm;
            the card is the same node when it comes back. */}
        <div className={!isInputFocused && !selectedVehicle ? 'contents' : 'hidden'}>
          <GarageActiveCountCard
            count={notebookInsideCount ?? 0}
            shimmerColor={shimmerColor}
          />
        </div>
      </main>

      {/* Dashboard Overlays (Modals & Fullscreen Views) */}
      <GarageDashboardOverlays
        garage={garage}
        isLocked={isLockedOrSuspended}
        isSubscribersOpen={showSubscribers}
        subscriberPage={subscriberPage}
        isReportsOpen={isReportsOpen}
        isPackageHistoryOpen={isPackageHistoryOpen}
        showTermsModal={showTermsModal}
        isBackupOpen={isBackupOpen}
        pendingBackupFile={pendingBackupFile}
        showToast={showToast}
        onCloseSubscribers={() => setShowSubscribers(false)}
        onCloseReports={() => setIsReportsOpen(false)}
        onClosePackageHistory={() => setIsPackageHistoryOpen(false)}
        onCloseTerms={() => setShowTermsModal(false)}
        onCloseBackup={() => { setIsBackupOpen(false); setPendingBackupFile(null); }}
        onPendingBackupFileConsumed={() => setPendingBackupFile(null)}
      />
    </div>
  );
});
