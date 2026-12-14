import React, { memo } from 'react';
import { Trash2 } from 'lucide-react';
import { Garage } from '../../types';
import type { GarageDeletionProgress } from '../../services/garageDeletionService';
import { ModalShell } from '../ui/ModalShell';

interface DeleteGarageConfirmModalProps {
  garage: Garage;
  isLoading: boolean;
  progress: GarageDeletionProgress | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Garage deletion confirm (audit F-19, Phase 4c). The body is bespoke —
 * a live server-reported deletion progress bar replaces the buttons while
 * the delete runs — but the overlay/panel skeleton, Escape, focus trap
 * and scroll lock now come from the shared ModalShell. Backdrop clicks
 * are ignored while the deletion is in flight (unchanged), and the
 * dialog is kept out of ConfirmDialog on purpose: its loading state is
 * richer than a confirm pair.
 */
export const DeleteGarageConfirmModal: React.FC<DeleteGarageConfirmModalProps> = memo(({
  garage,
  isLoading,
  progress,
  onConfirm,
  onCancel
}) => {
  // Real progress: the Worker reports how many of its sweep collections are
  // fully deleted (sweepIndex/sweepTotal). Finalizing means every collection
  // is swept — the bar reads full while the last bookkeeping finishes.
  const sweepTotal = progress?.sweepTotal ?? 0;
  const sweepIndex = progress?.sweepIndex ?? 0;
  const fraction = progress?.phase === 'complete' || progress?.phase === 'finalizing'
    ? 1
    : sweepTotal > 0
      ? Math.min(1, Math.max(0, sweepIndex / sweepTotal))
      : 0;
  const percent = Math.round(fraction * 100);

  return (
  <ModalShell
    onClose={onCancel}
    closeOnBackdrop={!isLoading}
    panelClassName="bg-white dark:bg-slate-900 w-full max-w-sm rounded-[2rem] p-6 sm:p-8 text-center border border-slate-200/80 dark:border-slate-800"
  >
    <div className="w-14 h-14 bg-red-500/10 text-red-500 rounded-2xl flex items-center justify-center mx-auto mb-4 border border-red-500/20 shrink-0">
      <Trash2 className="w-7 h-7" />
    </div>
    <h3 className="text-xl font-black text-slate-900 dark:text-white mb-2">حذف الجراج؟</h3>
    <p className="text-slate-500 dark:text-slate-400 text-sm mb-6 leading-relaxed">
      سيتم حذف جراج <span className="inline-block px-2.5 py-0.5 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white font-black rounded-lg text-xs font-mono">{garage.name}</span> وكامل بياناته نهائياً من النظام.
    </p>

    {isLoading ? (
      <div className="space-y-4" aria-live="polite">
        <p className="text-slate-500 dark:text-slate-400 text-sm leading-relaxed">
          جاري حذف بيانات الجراج والتحقق من اكتمال العملية. لا تبدأ عملية حذف أخرى.
        </p>
        <div className="flex items-end justify-between text-slate-900 dark:text-white" dir="ltr">
          <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
            {progress?.processed ?? 0} سجل تم حذفه
          </span>
          <span className="text-xs font-black font-mono text-slate-900 dark:text-white">{percent}%</span>
        </div>
        <div
          role="progressbar"
          aria-label="تقدم حذف الجراج"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`${progress?.processed ?? 0} سجل تمت معالجته`}
          className="h-3 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"
        >
          <div
            className="h-full rounded-full bg-red-500 transition-[width] duration-300 ease-out"
            style={{ width: `${fraction * 100}%` }}
          />
        </div>
      </div>
    ) : (
      <div className="space-y-3 pt-1">
        <button
          onClick={onConfirm}
          disabled={isLoading}
          className="w-full py-3.5 bg-red-600 text-white rounded-2xl font-black text-base disabled:opacity-50 outline-none cursor-pointer shadow-lg shadow-red-600/20"
        >
          نعم، حذف الجراج
        </button>
        <button
          onClick={onCancel}
          className="w-full py-3 bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-2xl font-bold text-sm outline-none cursor-pointer"
        >
          إلغاء
        </button>
      </div>
    )}
  </ModalShell>
  );
});
