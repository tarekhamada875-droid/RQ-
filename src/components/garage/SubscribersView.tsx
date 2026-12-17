import { memo, useCallback, useMemo, useRef } from 'react';
import { Users, Plus, Search, ChevronRight, ChevronDown } from 'lucide-react';
import { Garage, Subscriber } from '../../types';
import { getCairoDateKey } from '../../../shared/domain/cairoDate';
import { parseDateKey } from '../../utils/dates';
import { arabicDaysAfter } from '../../utils/arabicPlurals';
import { SubscriberModals } from './SubscriberModals';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import type { SharedSubscriberPage } from '../../hooks/useGarageDashboardLiveData';
import { SubscriberCard } from './subscribers/SubscriberCard';
import { useSubscriberList } from './subscribers/useSubscriberList';
import { useSubscriberForm } from './subscribers/useSubscriberForm';
import { FastInput } from '../ui/FastInput';
import { Arrive } from '../ui/Arrive';

// Audit F-7 (Phase 3, 2026-11-26): the local parseDateKey copy was deleted —
// the shared export from utils/dates.ts is now the single definition. Same
// behavior (safeDate fallback on invalid input), one home.

export type SubscriberStatus = {
  label: string;
  color: string;
  isAlert: boolean;
  isExpired: boolean;
  alertMessage: string;
};

// Static status configs allocated once at module load, not per-subscriber-per-render.
const STATUS_EXPIRED: SubscriberStatus = {
  label: 'منتهي الصلاحية',
  color: 'bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border-red-200 dark:border-red-900',
  isAlert: true,
  isExpired: true,
  alertMessage: 'تنبيه: اشتراك المشترك ده خلص. جدّده أو امسح بياناته نهائياً.',
};

const STATUS_EXPIRES_TODAY: SubscriberStatus = {
  label: 'هيخلص النهارده',
  color: 'bg-yellow-50 dark:bg-yellow-950/40 text-yellow-700 dark:text-yellow-400 border-yellow-200 dark:border-yellow-900',
  isAlert: true,
  isExpired: false,
  alertMessage: 'تنبيه: اشتراك المشترك ده هيخلص النهارده.',
};

const STATUS_ACTIVE: SubscriberStatus = {
  label: 'ساري',
  color: 'bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-900',
  isAlert: false,
  isExpired: false,
  alertMessage: '',
};

const EXPIRING_COLOR = 'bg-yellow-50 dark:bg-yellow-950/40 text-yellow-700 dark:text-yellow-400 border-yellow-200 dark:border-yellow-900';

interface SubscribersViewProps {
  garage: Garage;
  onClose: () => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  subscriberPage?: SharedSubscriberPage;
}

/**
 * Orchestrator for the subscribers fullscreen view.
 *
 * Split (Tier-2 refactor #3) from a 678-line god component into:
 * - useSubscriberList: list state + Firestore subscription + pagination
 * - useSubscriberForm: form draft state + add/edit/renew/delete handlers
 * - SubscriberCard: per-item render with its own memo boundary
 * - this file: composition + header + search + list layout
 *
 * Form keystrokes no longer re-render the list (the list hook's state is
 * isolated from the form hook's state). Each subscriber card has its own
 * React.memo boundary so editing one card's state doesn't re-render the others.
 */
export const SubscribersView = memo(({ garage, onClose, showToast, subscriberPage }: SubscribersViewProps) => {
  useBodyScrollLock();

  const {
    subscribers,
    filteredSubscribers,
    hasMoreSubscribers,
    isLoadingMoreSubscribers,
    isInitialLoad,
    searchQuery,
    setSearchQuery,
    handleLoadMoreSubscribers,
  } = useSubscriberList(garage.id, subscriberPage ?? null, showToast);

  const form = useSubscriberForm(garage, showToast, () => {});

  // Day-granular today reference. Only the calendar day matters for status,
  // so this recomputes at most once per day (not per render — the string is
  // stable across renders within the same day).
  const todayDateObj = useMemo(() => parseDateKey(getCairoDateKey()), []);

  // Cached per endDate string so the `status` prop handed to SubscriberCard is
  // referentially stable across renders. Without this, the ≤3-days branch
  // allocated a fresh object per subscriber per render, which defeated the
  // card's React.memo boundary and re-rendered the whole list every time.
  const statusCacheRef = useRef(new Map<string, SubscriberStatus>());

  const getStatus = useCallback((endStr: string): SubscriberStatus => {
    const cached = statusCacheRef.current.get(endStr);
    if (cached) return cached;

    const end = parseDateKey(endStr);
    const diffTime = end.getTime() - todayDateObj.getTime();
    const diffDays = Math.ceil(diffTime / 86400000);

    let status: SubscriberStatus;
    if (diffDays < 0) status = STATUS_EXPIRED;
    else if (diffDays === 0) status = STATUS_EXPIRES_TODAY;
    else if (diffDays <= 3)
      status = {
        label: `هيخلص بعد ${arabicDaysAfter(diffDays)}`,
        color: EXPIRING_COLOR,
        isAlert: true,
        isExpired: false,
        alertMessage: `تنبيه: اشتراك المشترك ده هيخلص بعد ${arabicDaysAfter(diffDays)}.`,
      };
    else status = STATUS_ACTIVE;

    statusCacheRef.current.set(endStr, status);
    return status;
  }, [todayDateObj]);

  return (
    <div className="fixed inset-0 bg-[#faf9f6] dark:bg-slate-950 z-[100] flex flex-col pt-safe px-safe overflow-hidden screen-slide" dir="rtl">
      {/* Header */}
      <header className="relative bg-[#faf9f6] dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-6 py-3 z-40 w-full shrink-0">
        <div className="max-w-4xl mx-auto flex items-center gap-4 w-full">
          <button
            type="button"
            onClick={onClose}
            className="w-10 h-10 bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 rounded-xl flex items-center justify-center outline-none shrink-0"
            aria-label="الرجوع"
            title="رجوع"
          >
            <ChevronRight className="w-5.5 h-5.5 text-amber-400 dark:text-slate-950 stroke-[3.5]" />
          </button>
          <div className="flex items-center gap-3">
            <div className="flex flex-col">
              <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 tracking-tight leading-none">الاشتراكات</h1>
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className={`flex-1 w-full max-w-4xl mx-auto p-4 sm:p-6 pb-[120px] stable-scrollbar ${form.showAddModal || form.showRenewModal ? 'overflow-hidden' : 'overflow-y-auto'}`}>
        {/* Add Subscriber Button */}
        <button
          onClick={form.handleOpenAdd}
          className="w-full bg-blue-600 text-white py-4 rounded-2xl font-black text-base flex items-center justify-center gap-2 outline-none mb-5 shadow-sm shadow-blue-500/10"
        >
          <Plus className="w-5 h-5 stroke-[3]" />
          <span>إضافة مشترك جديد</span>
        </button>

        {/* Search */}
        <div className="relative mb-6">
          <Search className="absolute right-4 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400" />
          <label htmlFor="subscribers-search" className="sr-only">
            البحث عن مشترك باللوحة أو الاسم أو رقم الهاتف
          </label>
          <FastInput
            defaultValue={searchQuery}
            onCommit={setSearchQuery}
            onLiveValue={setSearchQuery}
            placeholder="بحث باللوحة أو الاسم أو رقم الهاتف..."
            className="w-full pl-4 pr-12 py-3.5 bg-[#faf9f6] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl focus:border-slate-400 dark:focus:border-slate-600 text-sm font-bold text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 font-medium"
            aria-label="البحث عن مشترك باللوحة أو الاسم أو رقم الهاتف"
          />
        </div>

        {/* List */}
        <div className="space-y-3">
          {isInitialLoad ? (
            // First-page hydration skeleton. Shown only until the first
            // Firestore snapshot (or shared subscriber page) lands, so the
            // user doesn't see a blank list area during initial load.
            <div className="space-y-3" aria-label="بيتحمل المشتركين">
              {[1, 2, 3, 4].map((item) => (
                <div key={item} className="h-28 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
              ))}
            </div>
          ) : filteredSubscribers.length === 0 ? (
            <div className="text-center py-12 bg-[#faf9f6] dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-800">
              <div className="w-16 h-16 bg-slate-50 dark:bg-slate-800 rounded-2xl flex items-center justify-center mx-auto mb-4">
                <Users className="w-8 h-8 text-slate-400 dark:text-slate-500" />
              </div>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100">{searchQuery ? 'لا توجد نتائج في القائمة المحمّلة' : 'لا يوجد مشتركون'}</p>
              <p className="text-xs text-slate-500 mt-1">{searchQuery && hasMoreSubscribers ? 'حمّل المزيد للبحث في السجلات الأقدم' : 'اضغط على زر "إضافة مشترك جديد" بالأعلى'}</p>
            </div>
          ) : (
            filteredSubscribers.map((subscriber: Subscriber, index: number) => (
              <Arrive key={subscriber.id} delay={Math.min(index, 8) * 35}>
                <SubscriberCard
                  subscriber={subscriber}
                  status={getStatus(subscriber.endDate)}
                  onRenew={form.handleOpenRenew}
                  onEdit={form.handleOpenEdit}
                  onDelete={form.handleDelete}
                />
              </Arrive>
            ))
          )}
        </div>
        {subscribers.length > 0 && (
          <p className="text-center text-xs text-slate-500 dark:text-slate-400 mt-5" aria-live="polite">
            يتم البحث في {subscribers.length} مشترك محمّل{hasMoreSubscribers ? 'ين؛ حمّل المزيد للبحث في السجلات الأقدم.' : '.'}
          </p>
        )}
        {hasMoreSubscribers && (
          <button
            type="button"
            onClick={handleLoadMoreSubscribers}
            disabled={isLoadingMoreSubscribers}
            className="w-full min-h-11 mt-3 px-4 py-3 bg-slate-100 dark:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-xl text-sm font-bold text-slate-700 dark:text-slate-200 flex items-center justify-center gap-2 "
          >
            <ChevronDown className="w-4 h-4" />
            <span>{isLoadingMoreSubscribers ? 'جارٍ تحميل المزيد...' : 'تحميل 50 مشتركاً أقدم'}</span>
          </button>
        )}
      </main>

      {/* Add/Edit/Renew/Delete Modals */}
      <SubscriberModals
        showAddModal={form.showAddModal}
        setShowAddModal={form.setShowAddModal}
        editingSubscriber={form.editingSubscriber}
        plateNumber={form.plateNumber}
        setPlateNumber={form.setPlateNumber}
        ownerName={form.ownerName}
        setOwnerName={form.setOwnerName}
        phone={form.phone}
        setPhone={form.setPhone}
        startDate={form.startDate}
        endDate={form.endDate}
        selectedDuration={form.selectedDuration}
        setSelectedDuration={form.setSelectedDuration}
        isPlateFocused={form.isPlateFocused}
        setIsPlateFocused={form.setIsPlateFocused}
        handleVirtualKeyPress={form.handleVirtualKeyPress}
        plateContainerRef={form.plateContainerRef}
        keypadContainerRef={form.keypadContainerRef}
        isSubmitting={form.isSubmitting}
        handleSubmit={form.handleSubmit}
        subscriberToDelete={form.subscriberToDelete}
        setSubscriberToDelete={form.setSubscriberToDelete}
        confirmDelete={form.confirmDelete}
        showRenewModal={form.showRenewModal}
        setShowRenewModal={form.setShowRenewModal}
        activeSubscriberForRenew={form.activeSubscriberForRenew}
        setActiveSubscriberForRenew={form.setActiveSubscriberForRenew}
        handleConfirmRenew={form.handleConfirmRenew}
        formatDisplayDate={form.formatDisplayDate}
      />
    </div>
  );
});
