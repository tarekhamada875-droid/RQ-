import { Building2 } from 'lucide-react';
import { Garage } from '../../types';

interface DelegateGarageCardProps {
  garage: Garage;
}

/**
 * Onboarding status card (owner decision 2027-01): a delegate only creates
 * garages. Package renewals go straight from the garage owner to the admin —
 * no request button, no request badges, no delegate attribution here.
 */
export const DelegateGarageCard = ({ garage: g }: DelegateGarageCardProps) => {
  const isPendingCreation = g.status === 'pending';

  return (
    <div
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
        <span className="self-start text-[11px] font-bold px-2.5 py-1 rounded-lg bg-[#16A34A]/15 text-[#12813C] dark:text-[#4ADE80]">
          نشط
        </span>
      )}
    </div>
  );
};
