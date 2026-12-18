/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, memo, useRef, useEffect } from 'react';
import { useBackHandler } from '../../hooks/backHandler';
import { ChevronRight, Trash2, MoreVertical, UserPlus, Settings } from 'lucide-react';
import { Garage } from '../../types';
import { useAdminGarageDetailsActions } from '../../hooks/useAdminGarageDetailsActions';
import { useToast } from '../../hooks/toast';
import { AdminGarageHeroCard } from './garage-details/AdminGarageHeroCard';
import { AdminGarageNominationCard } from './garage-details/AdminGarageNominationCard';
import { AdminGaragePackageCharge } from './garage-details/AdminGaragePackageCharge';
import { AdminGarageFinancialsSection } from './garage-details/AdminGarageFinancialsSection';
import { AdminGarageSettingsSection } from './AdminGarageSettingsSection';
import { AdminGarageModals } from './garage-details/AdminGarageModals';

interface AdminGarageDetailsViewProps {
  selectedGarageForDetails: Garage;
  /** The whole garage list — fuels the nomination picker (referral reward). */
  allGarages?: Garage[];
  setView: (view: any) => void;
  setSelectedGarageForDetails: (garage: Garage | null) => void;
  setShowDeleteConfirm: (show: boolean) => void;
  isLoading: boolean;
  setIsLoading: (loading: boolean) => void;
  onRefreshAdminLists?: () => Promise<void>;
}

/**
 * The wallet layout (owner pick, design «ب — الفلوس أولاً», 2026-12-17):
 * the package counter is the hero, charging sits right under it with the
 * purchase history attached, and everything else is slim rows. The one
 * dangerous action — stopping the service — lives at the very bottom and
 * needs two taps.
 */
export const AdminGarageDetailsView = memo(({
  selectedGarageForDetails,
  allGarages = [],
  setView,
  setSelectedGarageForDetails,
  setShowDeleteConfirm,
  isLoading,
  setIsLoading,
  onRefreshAdminLists,
}: AdminGarageDetailsViewProps) => {
  // ── UI toggle state (stays in the view) ──────────────────────────────
  const [showMenu, setShowMenu] = useState(false);
  const [isRatesOpen, setIsRatesOpen] = useState(false);
  const [isNominationOpen, setIsNominationOpen] = useState(false);
  const [showEditGaragePinModal, setShowEditGaragePinModal] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);

  // ── Back-handler registrations ──────────────────────────────────────
  useBackHandler(() => { setShowEditGaragePinModal(false); return true; }, showEditGaragePinModal);
  useBackHandler(() => { setShowMenu(false); return true; }, showMenu);

  // ── Actions + business state (extracted to hook) ─────────────────────
  const { showToast } = useToast();
  const actions = useAdminGarageDetailsActions({
    garage: selectedGarageForDetails,
    setSelectedGarageForDetails,
    isLoading,
    setIsLoading,
    onRefreshAdminLists,
    showToast,
  });

  const isStopped = selectedGarageForDetails.isLocked || selectedGarageForDetails.isSuspended;

  // Two-tap stop: the first tap arms the button (and disarms itself after
  // 3s), the second tap actually stops the service. Enabling it back is a
  // single tap — the safe direction never needs friction.
  const handleStopTap = () => {
    if (isStopped) {
      void actions.handleToggleLock();
      return;
    }
    if (!confirmStop) {
      setConfirmStop(true);
      setTimeout(() => setConfirmStop(false), 3000);
      return;
    }
    setConfirmStop(false);
    void actions.handleToggleLock();
  };

  // ── Menu click-outside ───────────────────────────────────────────────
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

  return (
    <div
      className={`h-screen bg-[#faf9f6] dark:bg-slate-950 font-sans pb-32 custom-scrollbar-slate text-right text-slate-900 dark:text-slate-100 ${showEditGaragePinModal ? 'overflow-hidden' : 'overflow-y-auto'}`}
      dir="rtl"
    >
      {/* Header */}
      <header className="sticky top-0 z-40 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-6 py-3.5 mb-6 elev-panel">
        <div className="max-w-5xl mx-auto flex justify-between items-center h-full">
          <div className="flex items-center gap-3">
            <button
              onClick={() => {
                setView('admin_dashboard');
                setSelectedGarageForDetails(null);
                setShowDeleteConfirm(false);
              }}
              className="flex items-center justify-center w-11 h-11 bg-slate-900 dark:bg-slate-800 text-white dark:text-slate-200 rounded-xl outline-none cursor-pointer shrink-0"
              title={'رجوع'}
            >
              <ChevronRight className={`w-5.5 h-5.5 text-white dark:text-slate-200 stroke-[3.5] `} />
            </button>
            <div>
              <h1 className="text-base font-black text-slate-900 dark:text-white leading-tight">{selectedGarageForDetails.name}</h1>
              <p className="text-[11px] font-bold text-slate-400 dark:text-slate-500">
                {'تفاصيل وإدارة الجراج'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 relative" ref={menuRef}>
            <button
              type="button"
              onClick={() => setShowMenu(!showMenu)}
              className={`w-11 h-11 rounded-xl flex items-center justify-center outline-none border ${showMenu ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'}`}
            >
              <MoreVertical className="w-5 h-5 text-slate-600 dark:text-slate-400 stroke-[2.5]" />
            </button>

            {showMenu && (
              <>
                <div
                  className="fixed inset-0 z-40 bg-slate-900/10 dark:bg-black/35"
                  onClick={() => setShowMenu(false)}
                />

                <div className={`absolute top-12 left-0 w-48 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl z-50 overflow-hidden p-2`}>
                  <button
                    onClick={() => {
                      setShowDeleteConfirm(true);
                      setShowMenu(false);
                    }}
                    className="w-full flex items-center gap-3 px-4 py-2.5 text-rose-600 rounded-xl text-xs font-bold"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>{'حذف الجراج'}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      <div className="max-w-5xl mx-auto px-6 space-y-4 arrive-group">
        <AdminGarageHeroCard
          garage={selectedGarageForDetails}
          onOpenEditPin={() => {
            actions.setGaragePinInput(actions.generateNewGaragePin());
            actions.setPinError('');
            setShowEditGaragePinModal(true);
          }}
        />

        <AdminGaragePackageCharge
          garage={selectedGarageForDetails}
          onCharged={(updated) => {
            setSelectedGarageForDetails({
              ...selectedGarageForDetails,
              packageEndsAt: updated.packageEndsAt,
              packageId: updated.packageId,
              packageName: updated.packageName,
            });
            void onRefreshAdminLists?.();
          }}
        />

        <AdminGarageFinancialsSection
          garage={selectedGarageForDetails}
          onToggleMonthlySubscribers={actions.handleToggleMonthlySubscribers}
        />

        {/* Slim rows: nomination + rates. Each expands in place. */}
        <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 px-4 elev-panel">
          <button
            type="button"
            onClick={() => setIsNominationOpen(!isNominationOpen)}
            className="w-full py-3.5 flex items-center gap-3 border-b border-slate-100 dark:border-slate-800 cursor-pointer"
          >
            <UserPlus className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
            <span className="text-[12.5px] font-black text-slate-900 dark:text-white flex-1 text-right">
              {'مين اللي رشّح الجراج ده؟'}
            </span>
            <span className="text-[10.5px] font-bold text-slate-400">
              {selectedGarageForDetails.referredByGarageName || 'بدون ترشيح'}
            </span>
            <ChevronRight className={`w-4 h-4 text-slate-400 transition-transform ${isNominationOpen ? '-rotate-90' : ''}`} />
          </button>
          {isNominationOpen && (
            <div className="py-3">
              <AdminGarageNominationCard
                garage={selectedGarageForDetails}
                allGarages={allGarages}
                onSave={actions.handleSaveNomination}
                isSaving={actions.isSavingNomination}
              />
            </div>
          )}

          <button
            type="button"
            onClick={() => setIsRatesOpen(!isRatesOpen)}
            className="w-full py-3.5 flex items-center gap-3 cursor-pointer"
          >
            <Settings className="w-4 h-4 text-slate-500 shrink-0" />
            <span className="text-[12.5px] font-black text-slate-900 dark:text-white flex-1 text-right">
              {'تعريفة أسعار الركنة'}
            </span>
            <span className="text-[10.5px] font-bold text-slate-400">
              {actions.rateCheck.allowed ? 'قابلة للتعديل' : `مقفولة ${actions.rateCheck.daysRemaining} يوم`}
            </span>
            <ChevronRight className={`w-4 h-4 text-slate-400 transition-transform ${isRatesOpen ? '-rotate-90' : ''}`} />
          </button>
          {isRatesOpen && (
            <div className="pb-3">
              <AdminGarageSettingsSection
                isZone3Open={isRatesOpen}
                setIsZone3Open={setIsRatesOpen}
                headerHidden
                rateCheck={actions.rateCheck}
                hourlyRateInput={actions.hourlyRateInput}
                setHourlyRateInput={actions.setHourlyRateInput}
                overnightRateInput={actions.overnightRateInput}
                setOvernightRateInput={actions.setOvernightRateInput}
                hasRateChanges={actions.hasRateChanges}
                isSavingRates={actions.isSavingRates}
                handleSaveRates={actions.handleSaveRates}
              />
            </div>
          )}
        </div>

        {/* Danger zone — the last thing on the page, behind two taps. */}
        <div className="pt-2">
          {!isStopped && confirmStop && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-3 py-2 text-[11px] font-black text-red-700 mb-2">
              {'اضغط مرة تانية للتأكيد — الجراج هيفوق عن العمل فوراً'}
            </div>
          )}
          <button
            type="button"
            disabled={actions.isUpdatingLock}
            onClick={handleStopTap}
            className={`w-full min-h-12 rounded-2xl font-black text-[12.5px] disabled:opacity-60 cursor-pointer ${
              isStopped
                ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                : 'bg-white dark:bg-slate-900 border-2 border-red-200 text-red-600'
            }`}
          >
            {actions.isUpdatingLock
              ? 'جاري المعالجة...'
              : isStopped
                ? 'تفعيل الجراج الآن'
                : '🛑 إيقاف الخدمة'}
          </button>
        </div>
      </div>

      {/* Modals */}
      <AdminGarageModals
        garage={selectedGarageForDetails}
        showEditGaragePinModal={showEditGaragePinModal}
        setShowEditGaragePinModal={setShowEditGaragePinModal}
        onRegeneratePin={() => {
          actions.setGaragePinInput(actions.generateNewGaragePin(actions.garagePinInput));
          actions.setPinError('');
        }}
        garagePinInput={actions.garagePinInput}
        setGaragePinInput={actions.setGaragePinInput}
        pinError={actions.pinError}
        setPinError={actions.setPinError}
        isUpdatingGaragePin={actions.isUpdatingGaragePin}
        onSaveGaragePin={actions.handleSaveGaragePin}
      />
    </div>
  );
});
