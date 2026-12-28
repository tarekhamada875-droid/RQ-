import React, { useState, memo, useMemo, useRef, useEffect, useCallback, Suspense } from 'react';
import { useBackHandler } from '../../hooks/backHandler';
import {
  Building2,
  PlusCircle,
  Loader2,
  RefreshCw
} from 'lucide-react';
import { Garage, Delegate } from '../../types';
import { useTheme } from '../../utils/ThemeContext';
import { sortGaragesNewestFirst } from '../../utils/dates';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { lazyWithRetry } from '../../utils/lazyWithRetry';
import { DelayedFallback, ModalSuspenseBackdrop } from '../layout/LoadingFallbacks';
// PR-G: lazy-load TermsAndConditionsModal
const TermsAndConditionsModal = lazyWithRetry(() => import('../modals/TermsAndConditionsModal').then(m => ({ default: m.TermsAndConditionsModal })));
import { DelegateDashboardOverlays } from './DelegateDashboardOverlays';
import { DelegateHeader } from './DelegateHeader';
import { CommissionHero } from './CommissionHero';
import { MySalesList } from './MySalesList';
import { DelegateGarageCard } from './DelegateGarageCard';
import { PackageRequestModal } from './PackageRequestModal';
import { delegateService, type DelegatePackageRequest, type DelegatePackageSale } from '../../services/delegateService';
import { useDelegateDashboard } from '../../hooks/delegateDashboardContext';
import { useToast } from '../../hooks/toast';
import { useAsyncAction } from '../../hooks/useAsyncAction';

interface DelegateDashboardViewProps {
  delegate: Delegate;
  allGarages: Garage[];
  onLogout: () => void;
  onCreateGarage: (e: React.FormEvent<HTMLFormElement>) => Promise<boolean>;
  isLoading: boolean;
}

export const DelegateDashboardView = memo(({
  delegate,
  allGarages,
  onLogout,
  onCreateGarage,
  isLoading,
}: DelegateDashboardViewProps) => {
  const { delegatePagination, delegateListsLoading, delegateListsError, delegateDashboardLoading, delegateDashboardError, onRetryDelegateDashboard, onLoadMoreDelegateGarages } = useDelegateDashboard();
  const { showToast } = useToast();
  const [showAddGarage, setShowAddGarage] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);
  const { theme, toggleTheme } = useTheme();

  // Package requests — fetched on mount so the delegate sees pending/rejected
  // badges on their garage cards.
  const [packageRequests, setPackageRequests] = useState<DelegatePackageRequest[]>([]);
  // Fail-loud (owner audit finding #2, 2026-12-05): a failed badge fetch must
  // never silently read as "no requests pending" — the delegate would trust a
  // wrong badge and the admin would never hear about the payment. The view
  // renders an explicit retry strip instead of a false all-clear.
  const [packageRequestsError, setPackageRequestsError] = useState(false);
  // The delegate's own sales record (fetched on mount, fail-quiet: an empty
  // history is a normal state, the section simply stays hidden).
  const [mySales, setMySales] = useState<DelegatePackageSale[]>([]);
  useEffect(() => {
    let cancelled = false;
    delegateService.listMyPackageSales()
      .then((sales) => { if (!cancelled) setMySales(sales); })
      .catch(() => { /* section stays hidden — the commission totals stay authoritative */ });
    return () => { cancelled = true; };
  }, []);
  const [showPackageRequestModal, setShowPackageRequestModal] = useState(false);
  const [packageRequestGarage, setPackageRequestGarage] = useState<Garage | null>(null);
  const [availablePackages, setAvailablePackages] = useState<Array<{ id: string; name: string; days: number; priceEgp: number }>>([]);
  const [selectedPackageId, setSelectedPackageId] = useState('');
  const [packageRequestError, setPackageRequestError] = useState<string | null>(null);
  const { isLoading: submittingPackageRequest, run: runPackageRequestSubmit } = useAsyncAction();

  // ── Back-handler registrations ──────────────────────────────────────
  useBackHandler(() => { setShowPackageRequestModal(false); setPackageRequestGarage(null); return true; }, showPackageRequestModal);
  useBackHandler(() => { setShowAddGarage(false); return true; }, showAddGarage);
  useBackHandler(() => { setShowTermsModal(false); return true; }, showTermsModal);
  useBackHandler(() => { setShowSettings(false); return true; }, showSettings);

  const refreshPackageRequests = useCallback(async () => {
    try {
      const requests = await delegateService.listMyPackageRequests();
      setPackageRequests(requests);
      setPackageRequestsError(false);
    } catch {
      // Fail loud — stale badges are worse than visible ones. The poll and
      // the retry strip recover; a transient failure must not toast.
      console.warn('[DelegateDashboard] package-requests fetch failed');
      setPackageRequestsError(true);
    }
  }, []);

  // Initial fetch + 30-second polling (only when the page is visible).
  // This keeps package request badges fresh without requiring a manual refresh.
  useEffect(() => {
    void refreshPackageRequests();

    let intervalId: ReturnType<typeof setInterval> | null = null;

    const startPolling = () => {
      if (intervalId) return;
      intervalId = setInterval(() => void refreshPackageRequests(), 300_000); // 5 min — was 30s
    };
    const stopPolling = () => {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshPackageRequests();
        startPolling();
      } else {
        stopPolling();
      }
    };

    if (document.visibilityState === 'visible') {
      startPolling();
    }
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refreshPackageRequests]);

  useBodyScrollLock(Boolean(showAddGarage || showPackageRequestModal));

  const settingsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (settingsRef.current && !settingsRef.current.contains(event.target as Node)) {
        setShowSettings(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Only show garages THIS delegate created — not referred ones.
  // The hook merges both lists, but per owner direction a delegate only
  // sees and manages garages they created themselves.
  const myGarages = useMemo(() => {
    return sortGaragesNewestFirst(
      (allGarages || []).filter(g => g.createdByDelegateId === delegate.id)
    );
  }, [allGarages, delegate.id]);

  const lifetimeCommission = Number.isFinite(Number(delegate.totalCommissionEarned))
    ? Number(delegate.totalCommissionEarned)
    : 0;
  // Unsettled commission = what the admin still owes the delegate (lifetime
  // earned minus what the admin has already settled/paid). When the admin
  // settles the account, this number drops to zero.
  const unsettledCommission = Number.isFinite(Number(delegate.totalRechargedAmount))
    ? Math.max(0, Number(delegate.totalRechargedAmount))
    : 0;
  const commissionValue = Math.max(lifetimeCommission, unsettledCommission);

  const handleOpenAddGarage = () => {
    setShowAddGarage(true);
  };

  const handleOpenPackageRequest = async (garage: Garage) => {
    setPackageRequestGarage(garage);
    setSelectedPackageId('');
    setPackageRequestError(null);
    setShowPackageRequestModal(true);
    try {
      const all = await delegateService.listPackages();
      setAvailablePackages(all.filter((p) => p.availableToDelegates));
    } catch {
      setAvailablePackages([]);
    }
  };

  const handleSubmitPackageRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!packageRequestGarage || submittingPackageRequest) return;
    // A request sells a WHOLE package — no free-form amount anymore. The
    // delegate picks the package the garage paid for; the price comes from
    // the catalog, and the delegate bonus is calculated from garage spending.
    const pkg = availablePackages.find((p) => p.id === selectedPackageId);
    if (!pkg) {
      setPackageRequestError('اختر الباقة اللي الجراج دفع فيها');
      return;
    }
    setPackageRequestError(null);
    await runPackageRequestSubmit(async () => {
      await delegateService.createPackageRequest(packageRequestGarage.id, pkg.id);
      await refreshPackageRequests();
      setShowPackageRequestModal(false);
      setPackageRequestGarage(null);
    }, (err: unknown) => {
      const msg = (err as { message?: string })?.message || '';
      if (msg.includes('PENDING_REQUEST_EXISTS')) {
        showToast('في طلب باقة لسه تحت المراجعة للجراج ده', 'error');
      } else {
        showToast('مش قادرين نبعت طلب الباقة دلوقتي. جرّب تاني.', 'error');
      }
    });
  };

  return (
    <div className={`h-screen h-[100dvh] w-full bg-slate-50 dark:bg-slate-950 flex flex-col overflow-x-hidden ${showAddGarage ? 'overflow-hidden' : 'overflow-y-auto'}`} dir="rtl">
      <DelegateHeader
        settingsRef={settingsRef}
        showSettings={showSettings}
        theme={theme}
        onToggleSettings={() => setShowSettings(!showSettings)}
        onCloseSettings={() => setShowSettings(false)}
        onSelectTheme={(next) => {
          if (next !== theme) toggleTheme();
          setShowSettings(false);
        }}
        onShowTerms={() => {
          setShowTermsModal(true);
          setShowSettings(false);
        }}
        onLogout={() => {
          onLogout();
          setShowSettings(false);
        }}
      />

      <main className="max-w-4xl mx-auto p-4 sm:p-6 w-full flex-1 flex flex-col gap-5 sm:gap-6 arrive-group">
        <CommissionHero commissionValue={commissionValue} unsettledCommission={unsettledCommission} />

        <MySalesList mySales={mySales} />

        {/* CREATE GARAGE — big obvious button, the delegate's main job */}
        <button
          type="button"
          onClick={handleOpenAddGarage}
          className="w-full bg-slate-900 dark:bg-[#16A34A] text-[#4ADE80] dark:text-slate-950 p-4 rounded-2xl font-black text-base flex items-center justify-center gap-2.5 shadow-sm cursor-pointer"
        >
          <PlusCircle className="w-6 h-6" />
          <span>افتح جراج جديد</span>
        </button>

        {/* GARAGE LIST — only garages this delegate created */}
        <div className="space-y-3">
          <h2 className="px-1 text-sm font-black text-slate-700 dark:text-slate-300">جراجاتك</h2>

          {delegateDashboardLoading && myGarages.length === 0 && (
            <div role="status" aria-live="polite" className="text-center py-12 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800">
              <Loader2 className="w-8 h-8 animate-spin text-[#16A34A] mx-auto mb-3" />
              <p className="text-slate-500 dark:text-slate-400 font-bold text-sm">بنجيب جراجاتك...</p>
            </div>
          )}

          {delegateDashboardError && myGarages.length === 0 && (
            <div role="alert" className="text-center py-8 px-4 bg-white dark:bg-slate-900 rounded-2xl border border-rose-200 dark:border-rose-900/60">
              <p className="text-rose-600 dark:text-rose-400 font-bold text-sm mb-4">مش قادرين نجيب جراجاتك. اتأكد من النت وجرّب تاني.</p>
              {onRetryDelegateDashboard && (
                <button
                  type="button"
                  onClick={onRetryDelegateDashboard}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-xl bg-slate-900 dark:bg-[#16A34A] text-white dark:text-slate-950 font-bold text-sm"
                >
                  <RefreshCw className="w-4 h-4" />
                  إعادة المحاولة
                </button>
              )}
            </div>
          )}

          {packageRequestsError && !delegateDashboardError && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#BBF7D0] bg-[#F0FDF4] px-4 py-3 dark:border-[#0B3D20]/60 dark:bg-[#052E16]/30">
              <p className="text-xs font-black text-[#14532D] dark:text-[#86EFAC]">
                {'تعذّر تحميل حالة طلبات الباقات — قد تكون اللوائح المعروضة قديمة.'}
              </p>
              <button
                type="button"
                onClick={() => void refreshPackageRequests()}
                className="cursor-pointer rounded-lg bg-[#12813C] px-3 py-1.5 text-xs font-black text-white"
              >
                {'إعادة المحاولة'}
              </button>
            </div>
          )}

          {/* Garage cards — tappable to request a package (active garages only) */}
          {myGarages.map(g => (
            <DelegateGarageCard
              key={g.id}
              garage={g}
              latestRequest={packageRequests.find(r => r.garageId === g.id)}
              onRequestPackage={(garage) => void handleOpenPackageRequest(garage)}
            />
          ))}

          {/* Empty state — onboarding for a new delegate */}
          {myGarages.length === 0 && !delegateDashboardLoading && !delegateDashboardError && (
            <div className="text-center py-16 bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-200 dark:border-slate-800">
              <Building2 className="w-10 h-10 text-slate-300 dark:text-slate-700 mx-auto mb-3" />
              <p className="text-slate-400 dark:text-slate-500 font-bold text-sm">لسه ما فتحت أي جراج — اضغط الزر فوق</p>
            </div>
          )}

          {delegateListsError && (
            <div role="alert" className="text-center text-rose-600 dark:text-rose-400 text-xs font-bold px-3 py-2">
              تعذر تحميل المزيد من الجراجات. يمكنك المحاولة مرة أخرى.
            </div>
          )}

          {delegatePagination?.createdGarages.hasMore && onLoadMoreDelegateGarages && (
            <button
              type="button"
              onClick={onLoadMoreDelegateGarages}
              disabled={delegateListsLoading}
              className="w-full min-h-[44px] mt-3 px-4 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-bold text-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {delegateListsLoading ? 'جارٍ تحميل المزيد...' : 'عرض المزيد من الجراجات'}
            </button>
          )}
        </div>
      </main>

      <DelegateDashboardOverlays
        showAddGarage={showAddGarage}
        setShowAddGarage={setShowAddGarage}
        onCreateGarage={onCreateGarage}
        allGarages={allGarages}
        isLoading={isLoading}
      />
      {showTermsModal && (
        <Suspense fallback={<DelayedFallback><ModalSuspenseBackdrop /></DelayedFallback>}>
        <TermsAndConditionsModal
          audience="delegate"
          onClose={() => setShowTermsModal(false)}
        />
        </Suspense>
      )}

      {showPackageRequestModal && packageRequestGarage && (
        <PackageRequestModal
          garage={packageRequestGarage}
          availablePackages={availablePackages}
          selectedPackageId={selectedPackageId}
          error={packageRequestError}
          submitting={submittingPackageRequest}
          onSelectPackage={setSelectedPackageId}
          onClose={() => setShowPackageRequestModal(false)}
          onSubmit={handleSubmitPackageRequest}
        />
      )}
    </div>
  );
});

DelegateDashboardView.displayName = 'DelegateDashboardView';
