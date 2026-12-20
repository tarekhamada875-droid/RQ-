import { FitText } from '../ui/FitText';
import { formatNumberEn } from '../../utils/money';

interface CommissionHeroProps {
  commissionValue: number;
  unsettledCommission: number;
}

export const CommissionHero = ({ commissionValue, unsettledCommission }: CommissionHeroProps) => (
  <div className="rounded-3xl border border-amber-200 bg-gradient-to-br from-amber-50 to-white p-6 dark:border-amber-900 dark:from-amber-950/40 dark:to-slate-900 elev-panel">
    <div className="grid grid-cols-2 gap-4 text-center">
      <div>
        <p className="text-[11px] font-bold text-amber-700 dark:text-amber-300 mb-1.5">
          إجمالي العمولات
        </p>
        <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
          <FitText minFontSize={20}>
            {formatNumberEn(commissionValue, { maximumFractionDigits: 1 })}
          </FitText>
          <span className="text-sm font-black text-amber-600 dark:text-amber-400">ج.م</span>
        </div>
      </div>
      <div className="border-r border-amber-200/60 dark:border-amber-900/60">
        <p className="text-[11px] font-bold text-amber-700 dark:text-amber-300 mb-1.5">
          غير مُصرف
        </p>
        <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
          <FitText minFontSize={20}>
            {formatNumberEn(unsettledCommission, { maximumFractionDigits: 1 })}
          </FitText>
          <span className="text-sm font-black text-amber-600 dark:text-amber-400">ج.م</span>
        </div>
      </div>
    </div>
  </div>
);
