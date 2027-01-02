import React, { Suspense } from 'react';
import { Garage, Delegate } from '../../types';
import type { GaragePaymentRequest } from '../../types';
import { useAdmin } from '../../hooks/adminContext';
import { parentTabOf , type AdminTab } from './adminTabs';
import { DelayedFallback } from '../layout/LoadingFallbacks';
import {
  Car,
  Users,
  Zap,
  Settings as SettingsIcon,
  Key,
  ChevronRight,
  ShieldCheck,
  Package,
  Banknote
} from 'lucide-react';

// PR-G: lazy-load the 9 admin tab views so they're code-split into separate
// chunks. The admin dashboard only shows one tab at a time, so eagerly
// loading all 9 views inflates the initial bundle with code the user may
// never visit. Each lazy import produces a separate chunk fetched on demand.
const AdminPeopleView = React.lazy(() => import('./AdminPeopleView').then(m => ({ default: m.AdminPeopleView })));
const AdminGaragesTabView = React.lazy(() => import('./AdminGaragesTabView').then(m => ({ default: m.AdminGaragesTabView })));
const AdminRequestsView = React.lazy(() => import('./AdminRequestsView').then(m => ({ default: m.AdminRequestsView })));
const AdminPinSettingsView = React.lazy(() => import('./AdminPinSettingsView').then(m => ({ default: m.AdminPinSettingsView })));
const AdminNumbersSettingsView = React.lazy(() => import('./AdminNumbersSettingsView').then(m => ({ default: m.AdminNumbersSettingsView })));
const AdminActiveSessionsView = React.lazy(() => import('./AdminActiveSessionsView').then(m => ({ default: m.AdminActiveSessionsView })));
const AdminPackagesView = React.lazy(() => import('./AdminPackagesView').then(m => ({ default: m.AdminPackagesView })));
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
  setActiveTab: (tab: AdminTab) => void;
  delegates: Delegate[];
  /** Server-authoritative pending garages (Worker /api/admin/pending-queues) —
      NOT derived from the paginated UI list (Phase 1 fix, owner audit #1). */
  pendingGarages: Garage[];
  /** Server-authoritative pending package requests (same endpoint). */
  garagePaymentRequests: GaragePaymentRequest[];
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
  garagePaymentRequests,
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
      <div className="mb-5 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="flex items-center gap-2 p-1.5 bg-slate-100 dark:bg-slate-800/80 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-x-auto scrollbar-hide no-scrollbar hide-scroll-bar touch-pan-x snap-x snap-mandatory">
            {/* Tab 1: Garages */}
            <button
              type="button"
              onClick={() => setActiveTab('garages')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'garages'
                  ? 'bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Car className={`w-4 h-4 ${activeTab === 'garages' ? 'text-current' : 'text-[#16A34A]'}`} />
              <span className="whitespace-nowrap">{'الجراجات'}</span>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-black shrink-0 ${
                activeTab === 'garages'
                  ? 'bg-[#4ADE80] text-slate-900 dark:bg-slate-950 dark:text-[#4ADE80]'
                  : 'bg-slate-300/70 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
              }`}>
                {approvedGarages.length}
              </span>
            </button>

            {/* Tab 2: Requests */}
            <button
              type="button"
              onClick={() => setActiveTab('requests')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'requests'
                  ? 'bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Zap className={`w-4 h-4 ${activeTab === 'requests' ? 'text-current' : 'text-rose-500'}`} />
              <span>{'الطلبات والمراجعات'}</span>
              {pendingGarages.length + garagePaymentRequests.length > 0 && (
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-black shrink-0 ${
                  activeTab === 'requests'
                    ? 'bg-[#4ADE80] text-slate-900 dark:bg-slate-950 dark:text-[#4ADE80]'
                    : 'bg-rose-500 text-white'
                }`}>
                  {pendingGarages.length + garagePaymentRequests.length}
                </span>
              )}
            </button>

            {/* Tab 3: People (Delegates) */}
            <button
              type="button"
              onClick={() => setActiveTab('people')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'people'
                  ? 'bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Users className={`w-4 h-4 ${(activeTab === 'people') ? 'text-current' : 'text-indigo-500'}`} />
              <span>{'الأشخاص'}</span>
            </button>

            {/* Tab 4: Packages — the billing surface, promoted out of Settings (owner simplification audit, 2026-12) */}
            <button
              type="button"
              onClick={() => setActiveTab('packages')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'packages'
                  ? 'bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Package className={`w-4 h-4 ${activeTab === 'packages' ? 'text-current' : 'text-[#16A34A]'}`} />
              <span>{'الباقات'}</span>
            </button>

            {/* Tab 5: Income — the owner's money view, promoted out of Settings */}
            <button
              type="button"
              onClick={() => setActiveTab('income')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                activeTab === 'income'
                  ? 'bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <Banknote className={`w-4 h-4 ${activeTab === 'income' ? 'text-current' : 'text-emerald-600'}`} />
              <span>{'الدخل'}</span>
            </button>

            {/* Tab 4: Settings */}
            <button
              type="button"
              onClick={() => setActiveTab('catalog_settings')}
              className={`flex shrink-0 snap-start items-center justify-center sm:flex-1 gap-2.5 px-4 py-2.5 rounded-xl font-black text-xs cursor-pointer ${
                  activeTab === 'catalog_settings' || activeTab === 'admin-pin' || activeTab === 'active_sessions' || activeTab === 'admin-numbers'
                  ? 'bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 '
                  : 'text-slate-500 '
              }`}
            >
              <SettingsIcon className={`w-4 h-4 ${(activeTab === 'catalog_settings' || activeTab === 'admin-pin' || activeTab === 'active_sessions' || activeTab === 'admin-numbers') ? 'text-current' : 'text-sky-500'}`} />
              <span>{'الإعدادات'}</span>
            </button>
          </div>
        </div>

      {/* key={activeTab} remounts the wrapper on every tab switch, replaying
          the screen-arrive entrance — each tab arrives like a fresh page.
          Depth pass A1 (owner request, 2026-12-05). */}
      <div key={activeTab} className="screen-arrive">
      <Suspense fallback={<TabLoadingFallback />}>
      {activeTab === 'people' ? (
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
                <div className="w-11 h-11 rounded-xl bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 flex items-center justify-center shrink-0">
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
                <div className="w-11 h-11 rounded-xl bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>مراجعة الأجهزة وإلغاء الجلسات</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>

            <div
              onClick={() => setActiveTab('admin-numbers')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 rounded-2xl cursor-pointer flex flex-col justify-between h-36 group "
            >
              <div className="flex items-center justify-between">
                <h3 className="font-black text-slate-900 dark:text-white text-base">{'أرقام المحفظة والأدمن'}</h3>
                <div className="w-11 h-11 rounded-xl bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 flex items-center justify-center shrink-0">
                  <Banknote className="w-5 h-5" />
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-400 font-bold">
                <span>{'تعديل رقم المحفظة ورقم هاتف الأدمن'}</span>
                <ChevronRight className={`w-4 h-4 text-slate-400 rotate-180`} />
              </div>
            </div>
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
          garagePaymentRequests={garagePaymentRequests}
          queuesLoading={queuesLoading}
          queuesError={queuesError}
          queuesTruncated={queuesTruncated}
          onRetryQueues={onRetryQueues}
          handleApproveGarage={handleApproveGarage}
          handleRejectGarage={handleRejectGarage}
        />
      ) : activeTab === 'active_sessions' ? (
        <AdminActiveSessionsView onLogout={onLogout} onImmediateLogout={onImmediateLogout} onBack={() => setActiveTab(parentTabOf('active_sessions'))} showToast={showToast} />
      ) : activeTab === 'packages' ? (
        <AdminPackagesView onBack={() => setActiveTab(parentTabOf('packages'))} showToast={showToast} />
      ) : activeTab === 'income' ? (
        <AdminIncomeView showToast={showToast} />
      ) : activeTab === 'admin-numbers' ? (
        <AdminNumbersSettingsView
          onCancel={() => setActiveTab(parentTabOf('admin-numbers'))}
        />
      ) : activeTab === 'admin-pin' ? (
        <AdminPinSettingsView
          onCancel={() => setActiveTab(parentTabOf('admin-pin'))}
        />
      ) : null}
      </Suspense>
      </div>
    </>
  );
};
