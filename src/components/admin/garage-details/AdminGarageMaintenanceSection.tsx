import { useState } from 'react';
import { Calculator, Loader2 } from 'lucide-react';
import { garageService } from '../../../services';
import { useToast } from '../../../hooks/toast';
import { formatArabicDigits } from '../../../utils/plates';
import type { Garage } from '../../../types';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

interface AdminGarageMaintenanceSectionProps {
  garage: Garage;
  onRefreshAdminLists?: () => Promise<void>;
}

/**
 * Zone 3 maintenance card (Phase 2, owner connected-audit plan):
 * exposes the server's `recalculate-cars-inside` healer. The server is
 * authoritative - it recounts inside vehicles from the vehicle records in
 * 450-doc pages, then heals BOTH counter copies (garage doc + maintained
 * summary). The dialog is a deliberate friction point: this rewrites the
 * counter, so it must never be a one-tap accident.
 */
export function AdminGarageMaintenanceSection({
  garage,
  onRefreshAdminLists,
}: AdminGarageMaintenanceSectionProps) {
  const { showToast } = useToast();
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [isRecalculating, setIsRecalculating] = useState(false);

  const handleRecalculate = async () => {
    if (isRecalculating) return;
    setIsRecalculating(true);
    try {
      const count = await garageService.recalculateCarsInside(garage.id);
      showToast(
        '\u062a\u0645\u062a \u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u062d\u0633\u0627\u0628 \u2014 \u0627\u0644\u0639\u062f\u062f \u0627\u0644\u0635\u062d\u064a\u062d: ' +
          formatArabicDigits(count) +
          ' \u0633\u064a\u0627\u0631\u0629',
        'success',
      );
      await onRefreshAdminLists?.();
    } catch (err) {
      console.error('[AdminGarageMaintenance] recalculate failed:', err);
      showToast(
        '\u0641\u0634\u0644\u062a \u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u062d\u0633\u0627\u0628\u060c \u062d\u0627\u0648\u0644 \u0645\u0631\u0629 \u0623\u062e\u0631\u0649',
        'error',
      );
    } finally {
      setIsRecalculating(false);
      setIsConfirmOpen(false);
    }
  };

  return (
    <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 elev-panel">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-xl flex items-center justify-center font-black">
            <Calculator className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-base font-black text-slate-900 dark:text-white">
              {'\u0625\u0639\u0627\u062f\u0629 \u062d\u0633\u0627\u0628 \u0627\u0644\u0633\u064a\u0627\u0631\u0627\u062a \u0628\u0627\u0644\u062f\u0627\u062e\u0644'}
            </h3>
            <p className="text-xs font-bold text-slate-500 dark:text-slate-400 mt-0.5">
              {'\u0627\u0644\u0639\u062f\u0627\u062f \u0627\u0644\u062d\u0627\u0644\u064a:'}{' '}
              <span className="text-slate-900 dark:text-white">
                {formatArabicDigits(garage.carsInside ?? 0)} {'\u0633\u064a\u0627\u0631\u0629'}
              </span>
            </p>
          </div>
        </div>

        <button
          onClick={() => setIsConfirmOpen(true)}
          disabled={isRecalculating}
          className="flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-sm font-black disabled:opacity-50 shrink-0"
        >
          {isRecalculating ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Calculator className="w-4 h-4" />
          )}
          {'\u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u062d\u0633\u0627\u0628'}
        </button>
      </div>

      <ConfirmDialog
        isOpen={isConfirmOpen}
        tone="warning"
        title={'\u0625\u0639\u0627\u062f\u0629 \u062d\u0633\u0627\u0628 \u0639\u062f\u062f \u0627\u0644\u0633\u064a\u0627\u0631\u0627\u062a \u0628\u0627\u0644\u062f\u0627\u062e\u0644\u061f'}
        message={
          '\u0633\u064a\u062a\u0645 \u0639\u062f \u0627\u0644\u0633\u064a\u0627\u0631\u0627\u062a \u0627\u0644\u0645\u0648\u062c\u0648\u062f\u0629 \u0628\u0627\u0644\u062f\u0627\u062e\u0644 \u0645\u0646 \u0627\u0644\u0633\u062c\u0644\u0627\u062a \u0627\u0644\u0641\u0639\u0644\u064a\u0629 \u0648\u062a\u062d\u062f\u064a\u062b \u0627\u0644\u0639\u062f\u0627\u062f \u0641\u064a \u0644\u0648\u062d\u0629 \u0627\u0644\u0625\u062f\u0627\u0631\u0629 \u0648\u0627\u0644\u062c\u0631\u0627\u062c.'
        }
        confirmText={'\u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u062d\u0633\u0627\u0628'}
        cancelText={'\u0631\u062c\u0648\u0639'}
        onConfirm={handleRecalculate}
        onCancel={() => setIsConfirmOpen(false)}
      />
    </section>
  );
}
