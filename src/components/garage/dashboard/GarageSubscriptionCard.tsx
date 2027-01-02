import { memo } from 'react';
import { AlertTriangle, Wallet } from 'lucide-react';
import { Garage } from '../../../types';
import { safeDate } from '../../../utils/dates';
import { formatNumberAr } from '../../../utils/money';
import { useSystemConfig } from '../../../hooks/useSystemConfig';

interface GarageSubscriptionCardProps {
  garage: Garage;
  /**
   * The notebook's copy of the expiry (the copy the engine enforces).
   * When the notebook profile exists it WINS over the feed snapshot —
   * offline, the feed can be days stale and must never contradict the
   * check-in refusals the owner is actually seeing.
   */
  notebookHasProfile?: boolean;
  notebookPackageEndsAt?: number | null;
}

// Package model: the garage buys TIME. This card shows how many days remain
// of the active package. Green while healthy, yellow in the last 5 days,
// red once expired — expired blocks NEW check-ins (PACKAGE_EXPIRED) but
// check-outs always work.
//
// When the package is expired or about to expire, the card also shows the
// owner's payment wallet number (from system config) and points the owner
// to the packages page, where the payment-request form sends the renewal
// straight to the admin (owner decision 2027-01). The admin sets the wallet
// number via POST /api/admin/update-system-config.
const LOW_DAYS_WARNING_THRESHOLD = 5;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const GarageSubscriptionCard = memo(({ garage, notebookHasProfile, notebookPackageEndsAt }: GarageSubscriptionCardProps) => {
  const systemConfig = useSystemConfig();
  const walletNumber = systemConfig?.paymentWalletNumber?.trim() || '';

  const effectivePackageEndsAt = notebookHasProfile ? notebookPackageEndsAt : garage.packageEndsAt;
  if (effectivePackageEndsAt == null) return null;

  const endsAt = safeDate(effectivePackageEndsAt).getTime();
  const now = Date.now();
  const daysRemaining = Math.max(0, Math.ceil((endsAt - now) / MS_PER_DAY));
  const isExpired = now >= endsAt;
  const isLow = !isExpired && daysRemaining <= LOW_DAYS_WARNING_THRESHOLD;
  const showWallet = (isExpired || isLow) && walletNumber;

  const borderClass = isExpired
    ? 'border-rose-500 dark:border-rose-400'
    : isLow
      ? 'border-yellow-400 dark:border-yellow-500'
      : 'border-[#16A34A] dark:border-emerald-500';
  const numberClass = isExpired
    ? 'text-rose-600 dark:text-rose-400'
    : isLow
      ? 'text-yellow-600 dark:text-yellow-400'
      : 'text-slate-900 dark:text-slate-100';
  const bannerText = isExpired ? 'انتهت الباقة — جدّد للمتابعة' : isLow ? 'الباقة على وشك الانتهاء' : null;

  return (
    <div className="flex gap-4 shrink-0 w-full select-none" id="persistent_balance_card">
      <div
        className={`flex-1 rounded-[20px] border flex flex-col items-center justify-center text-center relative overflow-hidden bg-white dark:bg-slate-900 shadow-[0_4px_12px_rgba(13,23,34,0.16)] ${borderClass}`}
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
        <div
          className={`relative z-10 py-1 px-4 flex justify-center text-4xl md:text-6xl font-black font-mono tabular-nums ${numberClass}`}
          aria-live="polite"
        >
          <span className="relative">
            {formatNumberAr(daysRemaining)}
            <span className="absolute right-full top-1/2 mr-2 -translate-y-1/2 text-sm md:text-base font-bold font-sans text-slate-500 dark:text-slate-400 whitespace-nowrap">
              {'يوم'}
            </span>
          </span>
        </div>
        {showWallet && (
          <div
            data-testid="renewal-wallet-number"
            className="relative z-10 mt-1 mb-1 px-3 py-1.5 rounded-xl bg-slate-900/5 dark:bg-white/5 flex items-center gap-2 max-w-full"
            dir="ltr"
          >
            <Wallet className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" aria-hidden="true" />
            <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 shrink-0" dir="rtl">للتجديد حوّل على:</span>
            <span className="text-sm font-black font-mono tabular-nums text-slate-900 dark:text-white truncate" dir="ltr">{walletNumber}</span>
          </div>
        )}
        <span className="sr-only">
          {isExpired ? 'انتهت الباقة — جدد من صفحة الباقات' : `متبقي ${formatNumberAr(daysRemaining)} يوم حتى نهاية الباقة`}
          {showWallet ? ` — للتجديد حوّل على المحفظة ${walletNumber} وابعت طلب التفعيل من صفحة الباقات` : ''}
        </span>
      </div>
    </div>
  );
});
