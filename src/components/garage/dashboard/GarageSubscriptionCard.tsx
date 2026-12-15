import { memo } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Garage } from '../../../types';
import { safeDate } from '../../../utils/dates';
import { formatNumberEn } from '../../../utils/money';

interface GarageSubscriptionCardProps {
  garage: Garage;
}

// Package model: the garage buys TIME. This card shows how many days remain
// of the active package. Green while healthy, yellow in the last 5 days,
// red once expired — expired blocks NEW check-ins (PACKAGE_EXPIRED) but
// check-outs always work.
const LOW_DAYS_WARNING_THRESHOLD = 5;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const GarageSubscriptionCard = memo(({ garage }: GarageSubscriptionCardProps) => {
  if (garage.packageEndsAt == null) return null;

  const endsAt = safeDate(garage.packageEndsAt).getTime();
  const now = Date.now();
  const daysRemaining = Math.max(0, Math.ceil((endsAt - now) / MS_PER_DAY));
  const isExpired = now >= endsAt;
  const isLow = !isExpired && daysRemaining <= LOW_DAYS_WARNING_THRESHOLD;

  const borderClass = isExpired
    ? 'border-rose-500 dark:border-rose-400'
    : isLow
      ? 'border-yellow-400 dark:border-yellow-500'
      : 'border-emerald-400 dark:border-emerald-500';
  const numberClass = isExpired
    ? 'text-rose-600 dark:text-rose-400'
    : isLow
      ? 'text-yellow-600 dark:text-yellow-400'
      : 'text-slate-900 dark:text-slate-100';
  const bannerText = isExpired ? 'انتهت الباقة — جدّد للمتابعة' : isLow ? 'الباقة على وشك الانتهاء' : null;

  return (
    <div className="flex gap-4 shrink-0 w-full select-none" id="persistent_balance_card">
      <div
        className={`flex-1 rounded-[1.75rem] border flex flex-col items-center justify-center text-center relative overflow-hidden bg-[#faf9f6] dark:bg-slate-900 elev-panel ${borderClass}`}
        role="status"
      >
        {bannerText && (
          <div
            data-testid="package-warning-indicator"
            className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/10 dark:bg-rose-500/15 text-rose-600 dark:text-rose-400 text-[11px] font-black"
          >
            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            <span>{bannerText}</span>
          </div>
        )}
        <span className="relative z-10 text-xs md:text-sm font-bold text-slate-500 dark:text-slate-400">
          {garage.packageName || 'باقة الجراج'}
        </span>
        <div
          className={`relative z-10 py-1 text-4xl md:text-7xl font-black font-mono tabular-nums ${numberClass}`}
          aria-live="polite"
        >
          {formatNumberEn(daysRemaining)}
        </div>
        <span className="relative z-10 text-xs md:text-sm font-bold text-slate-500 dark:text-slate-400">
          {'يوم متبقي'}
        </span>
        <span className="sr-only">
          {isExpired ? 'انتهت الباقة' : `متبقي ${daysRemaining} يوم حتى نهاية الباقة`}
        </span>
      </div>
    </div>
  );
});
