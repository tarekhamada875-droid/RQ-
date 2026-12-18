import { Suspense } from "react";
import { AlertTriangle } from "lucide-react";
import { SubscribersView } from "./SubscribersView";
import { GaragePackageHistoryView } from "./GaragePackageHistoryView";
import { GarageBackupView } from "./dashboard/GarageBackupView";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { DelayedFallback, ModalSuspenseBackdrop, PageSkeleton } from "../layout/LoadingFallbacks";
import type { Garage } from "../../types";
import type { SharedSubscriberPage } from "../../hooks/useGarageDashboardLiveData";

const GarageReportsLazy = lazyWithRetry(() => import("./GarageReportsView").then((module) => ({ default: module.GarageReportsView })));
// lazy-load TermsAndConditionsModal
const TermsAndConditionsModal = lazyWithRetry(() => import("../modals/TermsAndConditionsModal").then(m => ({ default: m.TermsAndConditionsModal })));

interface GarageDashboardOverlaysProps {
  garage: Garage;
  isLocked: boolean;
  isSubscribersOpen: boolean;
  subscriberPage: SharedSubscriberPage | null;
  isReportsOpen: boolean;
  isPackageHistoryOpen: boolean;
  showTermsModal: boolean;
  isBackupOpen: boolean;
  pendingBackupFile?: File | null;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  onCloseSubscribers: () => void;
  onCloseReports: () => void;
  onClosePackageHistory: () => void;
  onCloseTerms: () => void;
  onCloseBackup: () => void;
  onPendingBackupFileConsumed: () => void;
}

export const GarageDashboardOverlays = ({
  garage,
  isLocked,
  isSubscribersOpen,
  subscriberPage,
  isReportsOpen,
  isPackageHistoryOpen,
  showTermsModal,
  isBackupOpen,
  pendingBackupFile,
  showToast,
  onCloseSubscribers,
  onCloseReports,
  onClosePackageHistory,
  onCloseTerms,
  onCloseBackup,
  onPendingBackupFileConsumed,
}: GarageDashboardOverlaysProps) => {

  return (
    <>
      {isLocked && (
        <div className="fixed inset-0 z-[90] bg-slate-900/95 flex items-center justify-center p-6 text-center">
          <div className="max-w-sm w-full">
            <div className="w-20 h-20 bg-white/10 rounded-xl flex items-center justify-center mx-auto mb-6">
              <AlertTriangle className="w-10 h-10 text-red-500" />
            </div>
            <h2 className="text-2xl font-black text-white mb-3">الجراج مغلق حالياً</h2>
            <div className="space-y-4 mb-8">
              <p className="text-base md:text-lg font-bold text-slate-400 dark:text-slate-300 leading-relaxed px-4">
                {garage.lockReason || "الخدمة متوقفة مؤقتاً — كلّم الإدارة."}
              </p>
            </div>
          </div>
        </div>
      )}
      {isSubscribersOpen && garage?.hasMonthlySubscribers && (
        <SubscribersView garage={garage} onClose={onCloseSubscribers} showToast={showToast} subscriberPage={subscriberPage ?? undefined} />
      )}
      {isReportsOpen && (
        <Suspense fallback={<DelayedFallback><PageSkeleton /></DelayedFallback>}>
          <GarageReportsLazy
            garage={garage}
            onClose={onCloseReports}
          />
        </Suspense>
      )}
      {isPackageHistoryOpen && (
        <GaragePackageHistoryView onClose={onClosePackageHistory} />
      )}
      {isBackupOpen && (
        <GarageBackupView
          garage={garage}
          onClose={onCloseBackup}
          pendingFile={pendingBackupFile}
          onPendingFileConsumed={onPendingBackupFileConsumed}
        />
      )}
      {showTermsModal && (
        <Suspense fallback={<DelayedFallback><ModalSuspenseBackdrop /></DelayedFallback>}>
          <TermsAndConditionsModal audience="garage" onClose={onCloseTerms} />
        </Suspense>
      )}
    </>
  );
};
