/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, memo } from 'react';
import { ChevronRight } from 'lucide-react';
import { garageService, type GaragePackageSale } from '../../services/garageService';
import { safeDate } from '../../utils/dates';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { formatNumberAr } from '../../utils/money';

interface GaragePackageHistoryViewProps {
  onClose: () => void;
}

const formatDate = (timestamp: unknown) => safeDate(timestamp).toLocaleDateString('ar-EG', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});

/**
 * The garage's package purchase history ("تاريخ الباقات" — rebuilt for the
 * package model after the credit version was retired). One card per charge:
 * what was bought, for how many days, for how much, and when.
 */
export const GaragePackageHistoryView = memo(({ onClose }: GaragePackageHistoryViewProps) => {
  const [sales, setSales] = useState<GaragePackageSale[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);

  useBodyScrollLock();

  useEffect(() => {
    let isMounted = true;
    setIsLoading(true);
    setHasError(false);
    garageService.getMyPackageSales()
      .then((page) => {
        if (!isMounted) return;
        setSales(page.sales);
      })
      .catch(() => {
        if (!isMounted) return;
        setHasError(true);
      })
      .finally(() => {
        if (isMounted) setIsLoading(false);
      });
    return () => { isMounted = false; };
  }, []);

  return (
    <div className="fixed inset-0 bg-[#faf9f6] dark:bg-slate-950 z-[100] flex flex-col pt-safe px-safe overflow-hidden screen-slide" dir="rtl">
      <header className="relative bg-[#faf9f6] dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3.5 z-40 w-full shrink-0">
        <div className="max-w-2xl mx-auto flex items-center gap-3 w-full">
          <button
            type="button"
            onClick={onClose}
            className="w-10 h-10 bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 rounded-xl flex items-center justify-center outline-none shrink-0"
            aria-label="الرجوع"
            title="رجوع"
          >
            <ChevronRight className="w-5.5 h-5.5 text-amber-400 dark:text-slate-950 stroke-[3.5]" />
          </button>
          <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 tracking-tight leading-none">{'تاريخ الباقات'}</h1>
        </div>
      </header>

      <main className="flex-1 w-full max-w-2xl mx-auto p-4 sm:p-6 pb-10 overflow-y-auto custom-scrollbar stable-scrollbar">
        {isLoading ? (
          <div className="space-y-3" aria-label="تحميل تاريخ الباقات">
            {[1, 2, 3].map((item) => (
              <div key={item} className="h-24 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
            ))}
          </div>
        ) : hasError ? (
          <div className="rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-5 py-8 text-center">
            <p className="font-bold text-rose-700 dark:text-rose-300">{'مش قادرين نعرض تاريخ الباقات دلوقتي.'}</p>
            <p className="mt-1 text-xs text-rose-600/80 dark:text-rose-400/80">{'جرّب تفتح الصفحة تاني.'}</p>
          </div>
        ) : sales.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-white/60 dark:bg-slate-900/60 px-5 py-10 text-center">
            <p className="text-sm font-bold text-slate-600 dark:text-slate-300">{'لسه مفيش باقة مفعّلة للجراج ده.'}</p>
            <p className="mt-1 text-xs text-slate-400 dark:text-slate-500">{'أول ما تتفعّل باقة، هيظهر هنا.'}</p>
          </div>
        ) : (
          <ul className="space-y-3 arrive-group">
            {sales.map((sale) => (
              <li
                key={sale.id}
                className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-black text-slate-900 dark:text-slate-100 truncate">{sale.packageName || 'باقة'}</p>
                  <p className="text-xs font-bold text-slate-400 dark:text-slate-500 shrink-0">{formatDate(sale.createdAt)}</p>
                </div>
                <div className="mt-2.5 flex items-center justify-between gap-3">
                  <p className="text-sm font-bold text-slate-700 dark:text-slate-300">
                    {`${formatNumberAr(sale.days)} يوم`}
                  </p>
                  <p className="text-xl font-black font-mono text-amber-600 dark:text-amber-400 leading-none">
                    {`${formatNumberAr(sale.priceEgp)} ج.م`}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
});
