import React, { Suspense } from 'react';
import { Garage, Delegate } from '../../types';
import type { DelegateCreditRequest } from '../../services/delegateService';
import { useAdmin } from '../../hooks/adminContext';
import { DelayedFallback } from '../layout/LoadingFallbacks';
import {
  Car,
  Users,
  Zap,
  Settings as SettingsIcon,
  Key,
  ChevronRight,
  ShieldCheck,
  Wallet,
  Coins,
  CalendarDays,
  Banknote
} from 'lucide-react';

// PR-G: lazy-load the 8 admin tab views so they're code-split into separate
// chunks. The admin dashboard only shows one tab at a time, so eagerly
// loading all 8 views inflates the initial bundle with code the user may
// never visit. Each lazy import produces a separate chunk fetched on demand.
const AdminPeopleView = React.lazy(() => import('./AdminPeopleView').then(m => ({ default: m.AdminPeopleView })));
const AdminGaragesTabView = React.lazy(() => import('./AdminGaragesTabView').then(m => ({ default: m.AdminGaragesTabView })));
const AdminRequestsView = React.lazy(() => import('./AdminRequestsView').then(m => ({ default: m.AdminRequestsView })));
const AdminPinSettingsView = React.lazy(() => import('./AdminPinSettingsView').then(m => ({ default: m.AdminPinSettingsView })));
const AdminActiveSessionsView = React.lazy(() => import('./AdminActiveSessionsView').then(m => ({ default: m.AdminActiveSessionsView })));
const AdminWalletSettingsView = React.lazy(() => import('./AdminWalletSettingsView').then(m => ({ default: m.AdminWalletSettingsView })));
const AdminCreditRateSettingsView = React.lazy(() => import('./AdminCreditRateSettingsView').then(m => ({ default: m.AdminCreditRateSettingsView })));
const AdminDailyGarageReportsView = React.lazy(() => import('./AdminDailyGarageReportsView').then(m => ({ default: m.AdminDailyGarageReportsView })));
const AdminIncomeView = React.lazy(() => import('./AdminIncomeView').then(m => ({ default: m.AdminIncomeView })));

// UX-C: loading fallback shown while a lazy tab chunk is fetching. Static
// ghost rows matching the tab card layout (no pulse — UI-LIGHT-SPEED). The
// DelayedFallback wrapper means warm-cache tab switches (<250ms) show no
// loading UI at all.
const TabLoadingFallback = () => (
  <DelayedFallback>
    <div className="space-y-4 py-2" aria-hidden="true">
      <div className="h-36 rounded-2xl bg-slate-200/70 dark:bg-slate-800/50" />
      <div className="h-36 rounded-2xl bg-slate-200/70 dark:bg-slate-800/50" />
      <div className="h-36 rounded-2xl bg-slate-200/70 dark:bg-slate-800/50" />
    </div>
  </DelayedFallback>
);

interface AdminNavigationAndViewsProps {
  activeTab: string;
  setActiveTab: (tab: any) => void;
  delegates: Delegate[];
  /** Server-authoritative pending garages (Worker /api/admin/pending-queues) —
      NOT derived from the paginated UI list (Phase 1 fix, owner audit #1). */
  pendingGarages: Garage[];
  /** Server-authoritative pending credit requests (same endpoint). */
  creditRequests: DelegateCreditRequest[];
  queuesLoading: boolean;
  queuesError: boolean;
  queuesTruncated: boolean;
  onRetryQueues: () => void;
  approvedGarages: Garage[];
  displayedGarages: Garage[];
  adminSearch: string;
  setAdminSearch: (s: string) => void;
  /** Phase 3 server search: amber retry strip state (fail-loud contract). */
  serverSearchError?: boolean;
  onRetryServerSearch?: () => void;
  onSelectGarage: (garage: Garage) => void;
  onSelectDelegate: (delegate: Delegate) => void;
  onOpenAddGarage?: () => void;
  handleApproveGarage: (g: Garage) => Promise<void>;
  handleRejectGarage: (g: Garage) => Promise<void>;
  showToast?: (message: string, type?: 'success' | 'error' | 'info') => void;
  onLogout: () => void;
  onImmediateLogout?: () => void;
}

export const AdminNavigationAndViews: React.FC<AdminNavigationAndViewsProps> = ({
  activeTab,
  setActiveTab,
  delegates,
  pendingGarages,
  creditRequests,
  queuesLoading,
  queuesError,
  queuesTruncated,
  onRetryQueues,
  approvedGarages,
  displayedGarages,
  adminSearch,
  setAdminSearch,
  serverSearchError,
  onRetryServerSearch,
  onSelectGarage,
  onSelectDelegate,
  onOpenAddGarage,
  handleApproveGarage,
  handleRejectGarage,
  showToast,
  onLogout,
  onImmediateLogout,
}) => {
  const { adminGarageHasMore, adminDelegateHasMore, adminListsLoading, adminListsError, onLoadMoreAdminGarages, onLoadMoreAdminDelegates, onRefreshAdminLists } = useAdmin();
  return (
    <>
      {/* Top Navigation Bar with Horizontal Scrolling */}
      {(
        <div className="mb-5 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="flex items-center gap-2 p-1.5 bg-slate-100 dark:bg-slate-800/80 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-x-auto scrollbar-hide no-scrollbar hide-scroll-bar touch-pan-x snap-x snap-mandatory">
            {/* Tab 1: Garages */}
            <button
              type="button"
              onClick={() => setActiveTab('garages')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'garages'
                  ? 'bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Car className={`w-4 h-4 ${activeTab === 'garages' ? 'text-current' : 'text-amber-500'}`} />
              <span>{'الجراجات'}</span>
            </button>

            {/* Tab 2: Requests */}
            <button
              type="button"
              onClick={() => setActiveTab('requests')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'requests'
                  ? 'bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Zap className={`w-4 h-4 ${activeTab === 'requests' ? 'text-current' : 'text-rose-500'}`} />
              <span>{'الطلبات والمراجعات'}</span>
              {pendingGarages.length + creditRequests.length > 0 && (
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-black shrink-0 ${
                  activeTab === 'requests'
                    ? 'bg-amber-400 text-slate-900 dark:bg-slate-950 dark:text-amber-400'
                    : 'bg-rose-500 text-white'
                }`}>
                  {pendingGarages.length + creditRequests.length}
                </span>
              )}
            </button>

            {/* Tab 3: People (Delegates) */}
            <button
              type="button"
              onClick={() => setActiveTab('people')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'people' || activeTab === 'delegates'
                  ? 'bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Users className={`w-4 h-4 ${(activeTab === 'people' || activeTab === 'delegates') ? 'text-current' : 'text-indigo-500'}`} />
              <span>{'الأشخاص'}</span>
            </button>

            {/* Tab 4: Settings */}
            <button
              type="button"
              onClick={() => setActiveTab('catalog_settings')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                  activeTab === 'catalog_settings' || activeTab === 'admin-pin' || activeTab === 'active_sessions' || activeTab === 'wallet_settings' || activeTab === 'credit_rate_settings' || activeTab === 'daily_garage_reports' || activeTab === 'income'
                  ? 'bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <SettingsIcon className={`w-4 h-4 ${(activeTab === 'catalog_settings' || activeTab === 'admin-pin' || activeTab === 'active_sessions' || activeTab === 'wallet_settings' || activeTab === 'credit_rate_settings' || activeTab === 'daily_garage_reports' || activeTab === 'income') ? 'text-current' : 'text-sky-500'}`} />
              <span>{'الإعدادات'}</span>
            </button>
          </div>
        </div>
      )}

      {/* key={activeTab} remounts the wrapper on every tab switch, replaying
          the screen-arrive entrance — each tab arrives like a fresh page.
          Depth pass A1 (owner request, 2026-12-05). */}
      <div key={activeTab} className="screen-arrive">
      <Suspense fallback={<TabLoadingFallback />}>
      {activeTab === 'people' || activeTab === 'delegates' ? (
        <AdminPeopleView
          delegates={delegates}
          allGarages={approvedGarages}
          onSelectDelegate={onSelectDelegate}
          hasMore={adminDelegateHasMore}
          isLoading={adminListsLoading}
          hasError={adminListsError}
          onLoadMore={onLoadMoreAdminDelegates}
          onRefresh={onRefreshAdminLists}
        />
      ) : activeTab === 'catalog_settings' ? (
        <div className="space-y-6 ">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-2 gap-5">
            {/* Add New Garage — removed from Settings; the Garages tab already
                has an "إضافة جراج جديد" button (AdminGaragesTabView), making
                this card redundant. */}

            {/* Admin PIN */}
            <div 
              onClick={() => setActiveTab('admin-pin')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 rounded-2xl cursor-pointer flex flex-col justify-between h-36 group "
            >
              <div className="flex items-center justify-between">
                <h3 className="font-black text-slate-900 dark:text-white text-base">{'رمز دخول الآدمن'}</h3>
                <div className="w-11 h-11 rounded-xl bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 flex items-center justify-center shrink-0">
                  <Key className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>{'تحديث رمز الحماية السري'}</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>

            {/* Active Devices */}
            <div
              onClick={() => setActiveTab('active_sessions')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 rounded-2xl cursor-pointer flex flex-col justify-between h-36 group "
            >
              <div className="flex items-center justify-between">
                <h3 className="font-black text-slate-900 dark:text-white text-base">الأجهزة والجلسات</h3>
                <div className="w-11 h-11 rounded-xl bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>مراجعة الأجهزة وإلغاء الجلسات</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>

            {/* Payment Wallet Number */}
            <div
              onClick={() => setActiveTab('wallet_settings')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 rounded-2xl cursor-pointer flex flex-col justify-between h-36 group "
            >
              <div className="flex items-center justify-between">
                <h3 className="font-black text-slate-900 dark:text-white text-base">رقم محفظة الدفع</h3>
                <div className="w-11 h-11 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0">
                  <Wallet className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>يُعرض لأصحاب الجراجات عند نفاد الرصيد</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>

            {/* Credit Rate */}
            <div
              onClick={() => setActiveTab('credit_rate_settings')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 rounded-2xl cursor-pointer flex flex-col justify-between h-36 group "
            >
              <div className="flex items-center justify-between">
                <h3 className="font-black text-slate-900 dark:text-white text-base">سعر الرصيد</h3>
                <div className="w-11 h-11 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0">
                  <Coins className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>كم جنيه يدفع الجراج مقابل رصيد واحد</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>

            {/* Daily Garage Reports */}
            <div
              onClick={() => setActiveTab('daily_garage_reports')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 rounded-2xl cursor-pointer flex flex-col justify-between h-36 group "
            >
              <div className="flex items-center justify-between">
                <h3 className="font-black text-slate-900 dark:text-white text-base">تقارير الجراجات اليومية</h3>
                <div className="w-11 h-11 rounded-xl bg-sky-500 text-white flex items-center justify-center shrink-0">
                  <CalendarDays className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>عرض ما حدث في أي جراج في يوم محدد</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>

            {/* Income — owner feature 2026-11-23: lifetime money-in + history */}
            <div
              onClick={() => setActiveTab('income')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 rounded-2xl cursor-pointer flex flex-col justify-between h-36 group "
            >
              <div className="flex items-center justify-between">
                <h3 className="font-black text-slate-900 dark:text-white text-base">{'الدخل'}</h3>
                <div className="w-11 h-11 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0">
                  <Banknote className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>إجمالي وسجل الفلس اللي الجراجات دفعته</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>

            {/* System Config Sync (perf plan 2026-11-21): moved OUT of the
                settings grid to the corner-menu drawer as a fullscreen page
                (owner request 2026-11-21) — same activation pattern as the
                garage dashboard's reports page. */}
          </div>
        </div>
      ) : activeTab === 'garages' ? (
        <AdminGaragesTabView
          displayedGarages={displayedGarages}
          hasMore={adminGarageHasMore && !adminSearch}
          isLoading={adminListsLoading}
          hasError={adminListsError}
          onLoadMore={onLoadMoreAdminGarages}
          onRefresh={onRefreshAdminLists}
          adminSearch={adminSearch}
          setAdminSearch={setAdminSearch}
          serverSearchError={serverSearchError}
          onRetryServerSearch={onRetryServerSearch}
          onSelectGarage={onSelectGarage}
          onOpenAddGarage={onOpenAddGarage || (() => {})}
        />
      ) : activeTab === 'requests' ? (
        <AdminRequestsView
          pendingGarages={pendingGarages}
          creditRequests={creditRequests}
          queuesLoading={queuesLoading}
          queuesError={queuesError}
          queuesTruncated={queuesTruncated}
          onRetryQueues={onRetryQueues}
          handleApproveGarage={handleApproveGarage}
          handleRejectGarage={handleRejectGarage}
        />
      ) : activeTab === 'active_sessions' ? (
        <AdminActiveSessionsView onLogout={onLogout} onImmediateLogout={onImmediateLogout} onBack={() => setActiveTab('catalog_settings')} showToast={showToast} />
      ) : activeTab === 'wallet_settings' ? (
        <AdminWalletSettingsView onBack={() => setActiveTab('catalog_settings')} />
      ) : activeTab === 'credit_rate_settings' ? (
        <AdminCreditRateSettingsView onBack={() => setActiveTab('catalog_settings')} />
      ) : activeTab === 'daily_garage_reports' ? (
        <AdminDailyGarageReportsView onBack={() => setActiveTab('catalog_settings')} />
      ) : activeTab === 'income' ? (
        <AdminIncomeView onBack={() => setActiveTab('catalog_settings')} showToast={showToast} />
      ) : activeTab === 'admin-pin' ? (
        <AdminPinSettingsView
          onCancel={() => setActiveTab('catalog_settings')}
        />
      ) : null}
      </Suspense>
      </div>
    </>
  );
};
