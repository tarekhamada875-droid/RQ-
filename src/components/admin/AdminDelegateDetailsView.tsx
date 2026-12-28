/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, memo } from 'react';
import { useBackHandler } from '../../hooks/backHandler';
import { ChevronRight, Users, Coins, Loader2, Trash2 } from 'lucide-react';
import { Delegate } from '../../types';
import type { View } from '../../types';
import { delegateService } from '../../services';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { useToast } from '../../hooks/toast';
import { formatNumberEn } from '../../utils/money';
import { AdminDelegateProfileCard } from './delegate-details/AdminDelegateProfileCard';
import { ConfirmDialog } from '../ui/ConfirmDialog';

interface AdminDelegateDetailsViewProps {
  delegate: Delegate;
  setView: (view: View) => void;
  setSelectedDelegate: (delegate: Delegate | null) => void;
  removeDelegate: (id: string) => Promise<void>;
}

export const AdminDelegateDetailsView = memo(({
  delegate,
  setView,
  setSelectedDelegate,
  removeDelegate,
}: AdminDelegateDetailsViewProps) => {
  const { isLoading, run: runSettleAction } = useAsyncAction();
  const { showToast } = useToast();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmSettle, setConfirmSettle] = useState(false);
  const [settledAtOverride, setSettledAtOverride] = useState<Date | null>(null);

  // ── Back-handler registrations ──────────────────────────────────────
  useBackHandler(() => { setConfirmSettle(false); return true; }, confirmSettle);
  useBackHandler(() => { setConfirmDelete(false); return true; }, confirmDelete);


  const lifetimeCommission = Number(delegate.totalCommissionEarned || 0);
  const unsettledCommission = settledAtOverride
    ? 0
    : Number(delegate.totalRechargedAmount || 0);
  const displayedLifetimeCommission = Math.max(lifetimeCommission, unsettledCommission);

  const handleSettleAccount = async () => {
    setConfirmSettle(false);
    // PR B (wiring audit): a failed settle used to be silent — the dialog
    // just closed and the stale numbers stayed on screen as if it worked.
    // The failure now surfaces as an error toast.
    await runSettleAction(async () => {
      await delegateService.settleDelegateAccount(
        delegate.id,
        Number(delegate.totalRechargedAmount || 0),
        delegate.lastSettledAt
      );
      setSettledAtOverride(new Date());
      setSelectedDelegate({
        ...delegate,
        totalRechargedAmount: 0,
        totalCommissionEarned: Math.max(Number(delegate.totalCommissionEarned || 0), Number(delegate.totalRechargedAmount || 0))
      });
    }, (err) => {
      console.error('Failed to settle delegate account:', err);
      showToast('تعذّر تسوية الحساب. حاول مرة أخرى.', 'error');
    });
  };

  const handleDelete = async () => {
    setConfirmDelete(false);
    try {
      await removeDelegate(delegate.id);
      setSelectedDelegate(null);
      setView('admin_dashboard');
    } catch (err) {
      // PR B (wiring audit): revocation failures used to be silent — the
      // dialog closed and the delegate kept access with no signal. The
      // failure now surfaces as an error toast.
      console.error('Failed to revoke delegate access:', err);
      showToast('تعذّر سحب الصلاحية. حاول مرة أخرى.', 'error');
    }
  };

  return (
    <div className="h-screen w-full bg-[#faf9f6] dark:bg-slate-950 flex flex-col font-sans text-right" dir="rtl">
      {/* Header — minimal: back + name + delete */}
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3.5 sticky top-0 z-40">
        <div className="max-w-4xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              onClick={() => {
                setSelectedDelegate(null);
                setView('admin_dashboard');
              }}
              className="flex items-center justify-center w-10 h-10 bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 rounded-xl outline-none cursor-pointer shrink-0"
            >
              <ChevronRight className="w-5 h-5 stroke-[3.5]" />
            </button>
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 bg-[#16A34A]/15 border border-[#16A34A]/30 text-[#16A34A] dark:text-[#4ADE80] rounded-xl flex items-center justify-center">
                <Users className="w-5 h-5" />
              </div>
              <h1 className="text-base font-black text-slate-900 dark:text-white">{delegate.name}</h1>
            </div>
          </div>
          <button
            onClick={() => setConfirmDelete(true)}
            className="w-10 h-10 rounded-xl flex items-center justify-center bg-rose-50 dark:bg-rose-950/30 text-rose-600 dark:text-rose-400 cursor-pointer"
            title={'سحب الصلاحية'}
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto w-full p-4 sm:p-6 pb-24">
        <div className="max-w-2xl mx-auto space-y-5">
          {/* HERO — two commission numbers (same pattern as delegate's own view) */}
          <div className="rounded-3xl border border-[#BBF7D0] bg-gradient-to-br from-[#F0FDF4] to-white p-6 dark:border-[#0B3D20] dark:from-[#052E16]/40 dark:to-slate-900">
            <div className="grid grid-cols-2 gap-4 text-center">
              <div>
                <p className="text-[11px] font-bold text-[#166534] dark:text-[#86EFAC] mb-1.5">
                  إجمالي العمولات
                </p>
                <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
                  <span className="text-2xl font-black text-[#12813C] dark:text-[#4ADE80]">
                    {formatNumberEn(displayedLifetimeCommission, { maximumFractionDigits: 0 })}
                  </span>
                  <span className="text-sm font-black text-[#12813C] dark:text-[#4ADE80]">ج.م</span>
                </div>
              </div>
              <div className="border-r border-[#BBF7D0]/60 dark:border-[#0B3D20]/60">
                <p className="text-[11px] font-bold text-[#166534] dark:text-[#86EFAC] mb-1.5">
                  غير مُصرف
                </p>
                <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
                  <span className="text-2xl font-black text-[#12813C] dark:text-[#4ADE80]">
                    {formatNumberEn(unsettledCommission, { maximumFractionDigits: 0 })}
                  </span>
                  <span className="text-sm font-black text-[#12813C] dark:text-[#4ADE80]">ج.م</span>
                </div>
              </div>
            </div>
          </div>

          {/* Settle button — only if there's unsettled commission */}
          {unsettledCommission > 0 && (
            <button
              type="button"
              onClick={() => setConfirmSettle(true)}
              disabled={isLoading}
              className="w-full bg-slate-900 dark:bg-[#16A34A] text-[#4ADE80] dark:text-slate-950 p-3.5 rounded-2xl font-black text-sm flex items-center justify-center gap-2.5 shadow-sm cursor-pointer disabled:opacity-50"
            >
              {isLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <Coins className="w-5 h-5" />}
              <span>صرف وتسوية العمولة</span>
            </button>
          )}

          {/* Profile card — name, phone, PIN */}
          <AdminDelegateProfileCard
            delegate={delegate}
           
            onPinUpdated={(newPin) => {
              setSelectedDelegate({ ...delegate, pin: newPin });
            }}
          />
        </div>
      </main>

      {/* Delete confirm dialog */}
      <ConfirmDialog
        isOpen={confirmDelete}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={handleDelete}
        tone="danger"
        title="سحب الصلاحية"
        message={
          <>
            هل أنت متأكد من سحب صلاحية المندوب "{delegate.name}"؟ لن يتمكن من تسجيل الدخول مرة أخرى.
          </>
        }
        confirmText="تأكيد السحب"
        cancelText="تراجع"
      />

      {/* Settle confirm dialog */}
      <ConfirmDialog
        isOpen={confirmSettle}
        onCancel={() => setConfirmSettle(false)}
        onConfirm={handleSettleAccount}
        tone="warning"
        title="تصفية الحساب"
        message={
          <>
            هل أنت متأكد من صرف {formatNumberEn(unsettledCommission)} ج.م للمندوب "{delegate.name}"؟ سيتم تسجيل التسوية.
          </>
        }
        icon={<Coins className="w-10 h-10" />}
        confirmText="تصفية الآن"
        cancelText="تراجع"
      />
    </div>
  );
});

AdminDelegateDetailsView.displayName = 'AdminDelegateDetailsView';
