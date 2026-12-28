import { FitText } from '../ui/FitText';
import { formatNumberEn } from '../../utils/money';

interface CommissionHeroProps {
  commissionValue: number;
  unsettledCommission: number;
}

export const CommissionHero = ({ commissionValue, unsettledCommission }: CommissionHeroProps) => (
  <div className="rounded-3xl border border-[#BBF7D0] bg-gradient-to-br from-[#F0FDF4] to-white p-6 dark:border-[#0B3D20] dark:from-[#052E16]/40 dark:to-slate-900 elev-panel">
    <div className="grid grid-cols-2 gap-4 text-center">
      <div>
        <p className="text-[11px] font-bold text-[#166534] dark:text-[#86EFAC] mb-1.5">
          إجمالي العمولات
        </p>
        <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
          <FitText minFontSize={20}>
            {formatNumberEn(commissionValue, { maximumFractionDigits: 1 })}
          </FitText>
          <span className="text-sm font-black text-[#12813C] dark:text-[#4ADE80]">ج.م</span>
        </div>
      </div>
      <div className="border-r border-[#BBF7D0]/60 dark:border-[#0B3D20]/60">
        <p className="text-[11px] font-bold text-[#166534] dark:text-[#86EFAC] mb-1.5">
          غير مُصرف
        </p>
        <div className="flex items-baseline justify-center gap-1 font-mono leading-none">
          <FitText minFontSize={20}>
            {formatNumberEn(unsettledCommission, { maximumFractionDigits: 1 })}
          </FitText>
          <span className="text-sm font-black text-[#12813C] dark:text-[#4ADE80]">ج.م</span>
        </div>
      </div>
    </div>
  </div>
);
