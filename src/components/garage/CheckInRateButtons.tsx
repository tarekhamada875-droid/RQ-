import { Loader2 } from 'lucide-react';
import { formatArabicDigits } from '../../utils/plates';

interface CheckInRateButtonsProps {
  hourlyRate: number;
  overnightRate: number;
  showBoth: boolean;
  showOnlyHourly: boolean;
  showOnlyOvernight: boolean;
  isPlateValid: boolean;
  isLoading: boolean;
  isDebouncing: boolean;
  onCheckIn: (type: 'hourly' | 'overnight') => void;
}

export const CheckInRateButtons = ({
  hourlyRate,
  overnightRate,
  showBoth,
  showOnlyHourly,
  showOnlyOvernight,
  isPlateValid,
  isLoading,
  isDebouncing,
  onCheckIn,
}: CheckInRateButtonsProps) => {
  const disabled = !isPlateValid || isLoading || isDebouncing;
  const loading = isLoading || isDebouncing;
  const active = isPlateValid && !isLoading && !isDebouncing;

  return (
    <div className="flex gap-4 mt-1">
      {(showBoth || showOnlyHourly) && (
        <button
          disabled={disabled}
          onClick={() => onCheckIn('hourly')}
          className={`tactile-press touch-manipulation ${showOnlyHourly ? 'w-full' : 'flex-1'} py-4 md:py-8 rounded-2xl md:rounded-[2rem] flex flex-col items-center justify-center gap-1 md:gap-2 focus-visible:ring-2 focus-visible:ring-amber-500 ${
            active
              ? 'bg-white dark:bg-slate-900 border-2 md:border-3 border-slate-900 dark:border-slate-100 text-slate-900 dark:text-slate-100 ' 
              : 'bg-slate-100 dark:bg-slate-800/40 border-2 border-slate-200 dark:border-slate-800/80 text-slate-400 dark:text-slate-600 cursor-not-allowed opacity-50'
          }`}
        >
          <div className="text-base md:text-2xl uppercase tracking-tight font-black flex items-center justify-center gap-2">
            {loading ? <Loader2 className="w-5 h-5 md:w-6 md:h-6 animate-spin" /> : 'ساعة'}
          </div>
          <span className={`text-[10px] md:text-xs font-black tracking-widest whitespace-nowrap ${
            isPlateValid ? 'text-slate-500 dark:text-slate-300' : 'text-slate-400/70 dark:text-slate-700'
          }`}>
            <span className="font-mono">{formatArabicDigits(hourlyRate)}</span> ج.م / ساعة
          </span>
        </button>
      )}
      {(showBoth || showOnlyOvernight) && (
        <button
          disabled={disabled}
          onClick={() => onCheckIn('overnight')}
          className={`tactile-press touch-manipulation ${showOnlyOvernight ? 'w-full' : 'flex-1'} py-4 md:py-8 rounded-2xl md:rounded-[2rem] flex flex-col items-center justify-center gap-1 md:gap-2 focus-visible:ring-2 focus-visible:ring-amber-500 ${
            active
              ? 'bg-amber-600 dark:bg-amber-600 border-2 md:border-3 border-amber-700 dark:border-amber-500 text-white font-black '
              : 'bg-slate-100 dark:bg-slate-800/40 border-2 border-slate-200 dark:border-slate-800/80 text-slate-400 dark:text-slate-600 cursor-not-allowed opacity-50'
          }`}
        >
          <div className="text-base md:text-2xl uppercase tracking-tight font-black flex items-center justify-center gap-2">
            {loading ? <Loader2 className="w-5 h-5 md:w-6 md:h-6 animate-spin" /> : 'مبيت'}
          </div>
          <span className={`text-[10px] md:text-xs font-black tracking-widest whitespace-nowrap ${
            isPlateValid ? 'text-slate-950/80 dark:text-slate-950/85' : 'text-slate-400/70 dark:text-slate-700'
          }`}>
            <span className="font-mono">{formatArabicDigits(overnightRate)}</span> ج.م مبيت
          </span>
        </button>
      )}
    </div>
  );
};
