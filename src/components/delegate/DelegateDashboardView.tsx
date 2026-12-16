import React, { useState, memo, useMemo, useRef, useEffect, useCallback, Suspense } from 'react';
import { useBackHandler } from '../../hooks/backHandler';
import {
  Building2,
  PlusCircle,
  LogOut,
  Users,
  Sun,
  Moon,
  Settings as SettingsIcon,
  FileText,
  Loader2,
  RefreshCw,
  Package,
  X,
  Clock,
  XCircle
} from 'lucide-react';
import { Garage, Delegate } from '../../types';
import { useTheme } from '../../utils/ThemeContext';
import { sortGaragesNewestFirst } from '../../utils/dates';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { FitText } from '../ui/FitText';
import { lazyWithRetry } from '../../utils/lazyWithRetry';
import { DelayedFallback, ModalSuspenseBackdrop } from '../layout/LoadingFallbacks';
// PR-G: lazy-load TermsAndConditionsModal
const TermsAndConditionsModal = lazyWithRetry(() => import('../modals/TermsAndConditionsModal').then(m => ({ default: m.TermsAndConditionsModal })));
import { DelegateDashboardOverlays } from './DelegateDashboardOverlays';
import { delegateService, type DelegatePackageRequest, type DelegatePackageSale } from '../../services/delegateService';
import { formatNumberEn } from '../../utils/money';
import { useDelegateDashboard } from '../../hooks/delegateDashboardContext';
import { useToast } from '../../hooks/toast';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { ModalShell } from '../ui/ModalShell';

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
  const [availablePackages, setAvailablePackages] = useState<Array<{ id: string; name: string; days: number; priceEgp: number; delegateCommissionEgp: number }>>([]);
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

  const commissionValue = Number.isFinite(Number(delegate.totalCommissionEarned))
    ? Number(delegate.totalCommissionEarned)
    : 0;
  // Unsettled commission = what the admin still owes the delegate (lifetime
  // earned minus what the admin has already settled/paid). When the admin
  // settles the account, this number drops to zero.
  const unsettledCommission = Number.isFinite(Number(delegate.totalRechargedAmount))
    ? Math.max(0, Number(delegate.totalRechargedAmount))
    : 0;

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
    // delegate picks the package the garage paid for; the price and the
    // commission come from the catalog, so nothing can be mistyped.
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
        showToast('يوجد طلب قيد المراجعة لهذا الجراج بالفعل', 'error');
      } else {
        showToast('تعذر إرسال طلب الباقة. حاول مرة أخرى.', 'error');
      }
    });
  };

  return (
    <div className={`h-screen h-[100dvh] w-full bg-slate-50 dark:bg-slate-950 flex flex-col overflow-x-hidden ${showAddGarage ? 'overflow-hidden' : 'overflow-y-auto'}`} dir="rtl">
      {/* Header — minimal: title + settings icon */}
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3 sticky top-0 z-40 ">
        <div className="max-w-4xl mx-auto flex justify-between items-center">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 bg-amber-500/15 border border-amber-500/30 text-amber-500 dark:text-amber-400 rounded-xl flex items-center justify-center">
              <Users className="w-5 h-5" />
            </div>
            <h1 className="text-base sm:text-lg font-black text-slate-900 dark:text-white leading-none">لوحة المندوب</h1>
          </div>

          {/* Settings dropdown (theme + terms + logout) */}
          <div className="relative" ref={settingsRef}>
            <button
              onClick={() => setShowSettings(!showSettings)}
              className={`w-10 h-10 rounded-xl flex items-center justify-center outline-none border ${showSettings ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700' : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800'}`}
              aria-label="الإعدادات"
            >
              <SettingsIcon className="w-5 h-5 text-slate-600 dark:text-slate-400" />
            </button>

            {showSettings && (
              <>
                <div
                  className="fixed inset-0 z-40 bg-slate-900/10 dark:bg-black/35"
                  onClick={() => setShowSettings(false)}
                />

                <div className="absolute top-12 left-0 w-56 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl z-50 overflow-hidden ">
                  <div className="p-3.5 flex flex-col gap-2">
                    <span className="font-bold text-xs text-slate-400 dark:text-slate-500 pr-1 select-none text-right">وضع الشاشة:</span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          if (theme !== 'light') toggleTheme();
                          setShowSettings(false);
                        }}
                        className={`flex-1 flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl border outline-none font-bold text-xs ${
                          theme === 'light'
                            ? 'bg-amber-500 border-amber-500 text-slate-950 font-black'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <Sun className="w-3.5 h-3.5" />
                        <span>النهاري</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          if (theme !== 'dark') toggleTheme();
                          setShowSettings(false);
                        }}
                        className={`flex-1 flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-xl border outline-none font-bold text-xs ${
                          theme === 'dark'
                            ? 'bg-amber-500 border-amber-500 text-slate-950 font-black'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <Moon className="w-3.5 h-3.5" />
                        <span>الليلي</span>
                      </button>
                    </div>
                  </div>

                  <div className="p-2 border-t border-slate-100 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() => {
                        setShowTermsModal(true);
                        setShowSettings(false);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2 text-right text-slate-700 dark:text-slate-300 rounded-xl font-bold text-xs cursor-pointer"
                    >
                      <FileText className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                      <span>الشروط والأحكام</span>
                    </button>
                  </div>

                  <div className="p-2 border-t border-slate-100 dark:border-slate-800">
                    <button
                      onClick={() => {
                        onLogout();
                        setShowSettings(false);
                      }}
                      className="w-full flex items-center gap-2.5 px-3 py-2.5 text-right text-red-600 dark:text-red-400 rounded-xl font-bold text-xs"
                    >
                      <LogOut className="w-4 h-4 rotate-180" />
                      <span>تسجيل الخروج</span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto p-4 sm:p-6 w-full flex-1 flex flex-col gap-5 sm:gap-6 arrive-group">
        {/* HERO — two commission numbers, front and center */}
        <div className="rounded-3xl border border-amber-200 bg-gradient-to-br from-amber-50 to-white p-6 dark:border-amber-900 dark:from-amber-950/40 dark:to-slate-900 elev-panel">
          <div className="grid grid-cols-2 gap-4 text-center">
            {/* Lifetime commission — everything earned, ever */}
            <div>
              <p className="text-[11px] font-bold text-amber-700 dark:text-amber-300 mb-1.5">
                إجمالي العمولات
              </p>
              <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
                <FitText minFontSize={20}>
                  {formatNumberEn(commissionValue, { maximumFractionDigits: 1 })}
                </FitText>
                <span className="text-sm font-black text-amber-600 dark:text-amber-400">ج.م</span>
              </div>
            </div>
            {/* Unsettled commission — what the admin still owes, hasn't paid yet */}
            <div className="border-r border-amber-200/60 dark:border-amber-900/60">
              <p className="text-[11px] font-bold text-amber-700 dark:text-amber-300 mb-1.5">
                غير مُصرف
              </p>
              <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
                <FitText minFontSize={20}>
                  {formatNumberEn(unsettledCommission, { maximumFractionDigits: 1 })}
                </FitText>
                <span className="text-sm font-black text-amber-600 dark:text-amber-400">ج.م</span>
              </div>
            </div>
          </div>
        </div>

        {/* MY SALES — every package this delegate sold (session-scoped) */}
        {mySales.length > 0 && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-2 elev-panel">
            <h3 className="text-[12.5px] font-black text-slate-900 dark:text-white">{'سجل مبيعاتك'}</h3>
            <ul className="space-y-2">
              {mySales.map((sale) => (
                <li key={sale.id} className="flex items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-2 last:border-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-[13px] font-black text-slate-900 dark:text-white truncate">{sale.packageName || 'باقة'}</p>
                    <p className="text-[11px] font-bold text-slate-400 truncate">{sale.garageName}</p>
                  </div>
                  <div className="text-left shrink-0">
                    <p className="text-sm font-black font-mono text-amber-600 dark:text-amber-400 leading-none">{`${formatNumberEn(sale.priceEgp)} ج.م`}</p>
                    <p className="text-[10px] font-bold text-slate-400 mt-1">
                      {new Date(sale.createdAt).toLocaleDateString('ar-EG')}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* CREATE GARAGE — big obvious button, the delegate's main job */}
        <button
          type="button"
          onClick={handleOpenAddGarage}
          className="w-full bg-slate-900 dark:bg-amber-500 text-amber-400 dark:text-slate-950 p-4 rounded-2xl font-black text-base flex items-center justify-center gap-2.5 shadow-sm cursor-pointer"
        >
          <PlusCircle className="w-6 h-6" />
          <span>افتح جراج جديد</span>
        </button>

        {/* GARAGE LIST — only garages this delegate created */}
        <div className="space-y-3">
          <h2 className="px-1 text-sm font-black text-slate-700 dark:text-slate-300">جراجاتك</h2>

          {delegateDashboardLoading && myGarages.length === 0 && (
            <div role="status" aria-live="polite" className="text-center py-12 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800">
              <Loader2 className="w-8 h-8 animate-spin text-amber-500 mx-auto mb-3" />
              <p className="text-slate-500 dark:text-slate-400 font-bold text-sm">جارٍ تحميل جراجاتك...</p>
            </div>
          )}

          {delegateDashboardError && myGarages.length === 0 && (
            <div role="alert" className="text-center py-8 px-4 bg-white dark:bg-slate-900 rounded-2xl border border-rose-200 dark:border-rose-900/60">
              <p className="text-rose-600 dark:text-rose-400 font-bold text-sm mb-4">تعذر تحميل جراجاتك. تحقق من الاتصال وحاول مرة أخرى.</p>
              {onRetryDelegateDashboard && (
                <button
                  type="button"
                  onClick={onRetryDelegateDashboard}
                  className="inline-flex items-center justify-center gap-2 min-h-[44px] px-4 rounded-xl bg-slate-900 dark:bg-amber-500 text-white dark:text-slate-950 font-bold text-sm"
                >
                  <RefreshCw className="w-4 h-4" />
                  إعادة المحاولة
                </button>
              )}
            </div>
          )}

          {packageRequestsError && !delegateDashboardError && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-900/60 dark:bg-amber-950/30">
              <p className="text-xs font-black text-amber-800 dark:text-amber-300">
                {'تعذّر تحميل حالة طلبات الباقات — قد تكون اللوائح المعروضة قديمة.'}
              </p>
              <button
                type="button"
                onClick={() => void refreshPackageRequests()}
                className="cursor-pointer rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-black text-white"
              >
                {'إعادة المحاولة'}
              </button>
            </div>
          )}

          {/* Garage cards — tappable to request a package (active garages only) */}
          {myGarages.map(g => {
            const isPendingCreation = g.status === 'pending';
            // Find the latest package request for this garage (if any)
            const latestRequest = packageRequests.find(r => r.garageId === g.id);
            const hasPendingPackageRequest = latestRequest?.status === 'pending';
            const hasRejectedPackageRequest = latestRequest?.status === 'rejected';
            return (
              <div
                key={g.id}
                className={`bg-white dark:bg-slate-900 border rounded-2xl p-4 flex flex-col gap-3 elev-tile ${
                  isPendingCreation
                    ? 'border-dashed border-slate-300 dark:border-slate-800 opacity-75'
                    : 'border-slate-200 dark:border-slate-800'
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <h3 className="font-black text-slate-900 dark:text-white text-base leading-snug">
                    {g.name}
                  </h3>
                  <div className="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center shrink-0">
                    <Building2 className="w-4 h-4" />
                  </div>
                </div>

                {isPendingCreation ? (
                  <span className="self-start text-[11px] font-bold px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
                    قيد مراجعة الإنشاء
                  </span>
                ) : (
                  <>
                    <span className="self-start text-[11px] font-bold px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400">
                      نشط
                    </span>

                    {/* Package request status badges */}
                    {hasPendingPackageRequest && (
                      <div className="flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-yellow-100 dark:bg-yellow-950/40 text-yellow-700 dark:text-yellow-400">
                        <Clock className="w-3 h-3" />
                        طلب باقة قيد المراجعة ({latestRequest?.packageName})
                      </div>
                    )}
                    {hasRejectedPackageRequest && (
                      <div className="flex flex-col gap-1 text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-rose-100 dark:bg-rose-950/40 text-rose-700 dark:text-rose-400">
                        <span className="flex items-center gap-1.5">
                          <XCircle className="w-3 h-3 shrink-0" />
                          تم رفض طلب الباقة ({latestRequest?.packageName})
                        </span>
                        {latestRequest?.rejectionReason && (
                          <span className="font-bold">السبب: {latestRequest.rejectionReason}</span>
                        )}
                      </div>
                    )}

                    {/* Request package button — hidden if a pending request exists */}
                    {!hasPendingPackageRequest && (
                      <button
                        type="button"
                        onClick={() => void handleOpenPackageRequest(g)}
                        className="self-start inline-flex items-center gap-1.5 text-xs font-black px-3 py-2 rounded-xl bg-slate-900 dark:bg-amber-500 text-amber-400 dark:text-slate-950 cursor-pointer"
                      >
                        <Package className="w-3.5 h-3.5" />
                        طلب باقة
                      </button>
                    )}
                  </>
                )}
              </div>
            );
          })}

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

      {/* Package Request Modal */}
      {showPackageRequestModal && packageRequestGarage && (
        <ModalShell
          onClose={() => setShowPackageRequestModal(false)}
          zIndex="z-50"
          overlayClassName="overflow-y-auto"
          panelClassName="bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl p-6 sm:p-8 relative my-auto border border-slate-200 dark:border-slate-800"
        >
            <div className="flex justify-between items-center mb-6">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-amber-500/15 border border-amber-500/30 text-amber-500 dark:text-amber-400 rounded-xl flex items-center justify-center">
                  <Package className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-lg font-black text-slate-900 dark:text-white">طلب باقة</h2>
                  <p className="text-xs font-bold text-slate-400">{packageRequestGarage.name}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowPackageRequestModal(false)}
                className="w-9 h-9 bg-red-500/10 text-red-500 rounded-xl flex shrink-0 items-center justify-center outline-none cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-right text-xs font-bold leading-relaxed text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
              اختر الباقة اللي الجراج دفع فيها. الطلب بيروح للإدارة للمراجعة، والباقة تنفّع بعد الموافقة.
            </p>

            <form onSubmit={handleSubmitPackageRequest} className="space-y-4 text-right">
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-500 dark:text-slate-400 mr-1">الباقة</label>
                {availablePackages.length === 0 ? (
                  <p className="text-xs font-bold text-slate-400 px-3 py-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                    لا توجد باقات متاحة حالياً — كلّم الإدارة
                  </p>
                ) : (
                  <div className="space-y-2">
                    {availablePackages.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => setSelectedPackageId(p.id)}
                        className={`w-full flex items-center justify-between px-4 py-3 rounded-xl border text-right ${
                          selectedPackageId === p.id
                            ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/30'
                            : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950'
                        }`}
                      >
                        <span className="font-black text-sm text-slate-900 dark:text-white">{p.name}</span>
                        <span className="font-mono text-xs font-bold text-slate-500 dark:text-slate-400">
                          {`${formatNumberEn(p.days)} يوم — ${formatNumberEn(p.priceEgp)} ج.م`}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {packageRequestError && (
                  <p role="alert" className="text-xs font-black text-rose-600 dark:text-rose-400">
                    {packageRequestError}
                  </p>
                )}
              </div>

              <button
                type="submit"
                disabled={submittingPackageRequest || availablePackages.length === 0}
                className="w-full bg-slate-900 dark:bg-amber-500 text-amber-400 dark:text-slate-950 rounded-xl py-3.5 font-black text-base disabled:opacity-50 mt-2 flex items-center justify-center gap-2"
              >
                {submittingPackageRequest ? <Loader2 className="w-5 h-5 animate-spin" /> : (
                  <>
                    <Package className="w-4 h-4" />
                    <span>إرسال الطلب</span>
                  </>
                )}
              </button>
            </form>
        </ModalShell>
      )}
    </div>
  );
});

DelegateDashboardView.displayName = 'DelegateDashboardView';
