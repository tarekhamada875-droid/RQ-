import React, { Suspense, useState, memo, useMemo, useRef, useEffect } from 'react';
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
import { DelegateGarageCard } from './DelegateGarageCard';
import { useDelegateDashboard } from '../../hooks/delegateDashboardContext';

interface DelegateDashboardViewProps {
  delegate: Delegate;
  allGarages: Garage[];
  onLogout: () => void;
  onCreateGarage: (e: React.FormEvent<HTMLFormElement>) => Promise<boolean>;
  isLoading: boolean;
}

/**
 * Delegates onboard garages — nothing else (owner decision 2027-01). Renewal
 * requests go straight from the garage owner to the admin; delegates never
 * create package requests, never see package sales, and never receive
 * renewal contact details. Commission comes from
 * `garages.createdByDelegateId` via rewardWrites.ts and lands in the same
 * settlement flow — no delegate-side sales surface exists anymore.
 */
export const DelegateDashboardView = memo(({
  delegate,
  allGarages,
  onLogout,
  onCreateGarage,
  isLoading,
}: DelegateDashboardViewProps) => {
  const { delegatePagination, delegateListsLoading, delegateListsError, delegateDashboardLoading, delegateDashboardError, onRetryDelegateDashboard, onLoadMoreDelegateGarages } = useDelegateDashboard();
  const [showAddGarage, setShowAddGarage] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);
  const { theme, toggleTheme } = useTheme();

  // ── Back-handler registrations ──────────────────────────────────────
  useBackHandler(() => { setShowAddGarage(false); return true; }, showAddGarage);
  useBackHandler(() => { setShowTermsModal(false); return true; }, showTermsModal);
  useBackHandler(() => { setShowSettings(false); return true; }, showSettings);

  useBodyScrollLock(Boolean(showAddGarage));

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

          {/* Garage cards — onboarding status only; renewals go garage → admin */}
          {myGarages.map(g => (
            <DelegateGarageCard key={g.id} garage={g} />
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
    </div>
  );
});

DelegateDashboardView.displayName = 'DelegateDashboardView';
