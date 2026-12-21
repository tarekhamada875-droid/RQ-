/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import {
  garageService,
  type GaragePackageOption,
  type GaragePackageSale,
  type GarageReferrer,
} from '../../services/garageService';
import { safeDate } from '../../utils/dates';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useSystemConfig } from '../../hooks/useSystemConfig';
import { formatNumberAr } from '../../utils/money';
import { normalizePhone } from '../../utils/plates';
import type { Garage } from '../../types';

interface GaragePackagesViewProps {
  garage: Garage;
  onClose: () => void;
}

type PackagesTab = 'mine' | 'prices' | 'history';
type LoadState = 'loading' | 'error' | 'ready';

const DAY_MS = 86_400_000;

const daysLeft = (endsAt: unknown): number | null => {
  if (endsAt == null) return null;
  const end = safeDate(endsAt).getTime();
  if (!Number.isFinite(end)) return null;
  return Math.max(0, Math.ceil((end - Date.now()) / DAY_MS));
};

// Static status colors only — the GPU contract forbids animating colors.
const stripTone = (days: number): string =>
  days > 7
    ? 'bg-emerald-500 text-emerald-950'
    : days >= 3
      ? 'bg-amber-400 text-amber-950'
      : 'bg-rose-400 text-rose-950';

const formatDate = (timestamp: unknown) =>
  safeDate(timestamp).toLocaleDateString('ar-EG', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

const TABS: { id: PackagesTab; label: string }[] = [
  { id: 'mine', label: 'باقتي' },
  { id: 'prices', label: 'الأسعار' },
  { id: 'history', label: 'السجل' },
];

/**
 * The garage's packages page ("الباقات" — view-only, owner pick 2026-12-20):
 * three tabs — my current package, the price catalog, and purchase history.
 * Garage owners cannot charge packages themselves (admin/delegate do that),
 * so there are deliberately no charge actions here. Motion follows the GPU
 * contract: only the shared arrive/screen-slide classes, transform+opacity,
 * no will-change, no backdrop blur, no color or layout animations, and no
 * perpetual loops — the «باقتي» tab works offline from the stored garage.
 */
export const GaragePackagesView = memo(({ garage, onClose }: GaragePackagesViewProps) => {
  const [tab, setTab] = useState<PackagesTab>('mine');
  const [options, setOptions] = useState<GaragePackageOption[]>([]);
  const [optionsState, setOptionsState] = useState<LoadState>('loading');
  const [sales, setSales] = useState<GaragePackageSale[]>([]);
  const [salesState, setSalesState] = useState<LoadState>('loading');
  const [referrer, setReferrer] = useState<GarageReferrer | null>(null);
  const systemConfig = useSystemConfig();

  useBodyScrollLock();

  const loadOptions = useCallback(() => {
    setOptionsState('loading');
    garageService
      .getPackages()
      .then((list) => {
        setOptions(list);
        setOptionsState('ready');
      })
      .catch(() => setOptionsState('error'));
  }, []);

  const loadSales = useCallback(() => {
    setSalesState('loading');
    garageService
      .getMyPackageSales()
      .then((page) => {
        setSales(page.sales);
        setSalesState('ready');
      })
      .catch(() => setSalesState('error'));
  }, []);

  useEffect(() => {
    loadOptions();
    loadSales();
    garageService
      .getReferrer()
      .then((referrer) => setReferrer(referrer))
      .catch(() => setReferrer(null));
  }, [loadOptions, loadSales]);

  const remaining = daysLeft(garage.packageEndsAt);
  const walletNumber = normalizePhone(systemConfig?.paymentWalletNumber ?? '');
  const adminPhone = normalizePhone(systemConfig?.supportPhone ?? '');

  const renderState = (
    state: LoadState,
    isEmpty: boolean,
    emptyText: string,
    onRetry: () => void,
  ) => {
    if (state === 'loading') {
      return (
        <div className="space-y-3" aria-label="تحميل">
          {[1, 2, 3].map((item) => (
            <div key={item} className="h-20 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
          ))}
        </div>
      );
    }
    if (state === 'error') {
      return (
        <div className="rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-5 py-8 text-center">
          <p className="font-bold text-rose-700 dark:text-rose-300">{'مش قادرين نحمّل البيانات دلوقتي.'}</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-3 min-h-11 px-5 rounded-xl bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 font-black text-sm outline-none"
          >
            {'إعادة المحاولة'}
          </button>
        </div>
      );
    }
    if (isEmpty) {
      return (
        <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-white/60 dark:bg-slate-900/60 px-5 py-10 text-center">
          <p className="text-sm font-bold text-slate-600 dark:text-slate-300">{emptyText}</p>
        </div>
      );
    }
    return null;
  };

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
          <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 tracking-tight leading-none">{'الباقات'}</h1>
        </div>
      </header>

      <main className="flex-1 w-full max-w-2xl mx-auto p-4 sm:p-6 pb-10 overflow-y-auto custom-scrollbar stable-scrollbar">
        <div className="grid grid-cols-3 gap-1 bg-slate-200/70 dark:bg-slate-800 rounded-xl p-1 mb-4" role="tablist" aria-label="الباقات">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`py-2 rounded-lg text-sm font-black outline-none ${
                tab === item.id
                  ? 'bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === 'mine' && (
          <div role="tabpanel" className="arrive-in">
            {remaining == null ? (
              <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-white/60 dark:bg-slate-900/60 px-5 py-10 text-center">
                <p className="text-sm font-bold text-slate-600 dark:text-slate-300">{'لسه مفيش باقة مفعّلة للجراج ده.'}</p>
              </div>
            ) : (
              <div className="rounded-3xl overflow-hidden bg-slate-900 text-white">
                <div className={`text-center py-3 font-black text-lg ${stripTone(remaining)}`}>
                  {garage.packageName || 'باقة'}
                </div>
                <div className="py-8 flex flex-col items-center">
                  <div className="text-7xl font-black tabular-nums leading-none">{formatNumberAr(remaining)}</div>
                  <div className="mt-2 text-lg text-slate-300 font-bold">{'يوم باقي'}</div>
                </div>
                <div className="text-center pb-5 text-amber-200 font-bold">
                  {`وقت التجديد ${formatDate(garage.packageEndsAt)}`}
                </div>
              </div>
            )}
            <p className="mt-4 text-center text-xs font-bold text-slate-400 dark:text-slate-500">
              {'الصفحة للعرض فقط — الشحن بيتم من الإدارة أو المندوب.'}
            </p>
          </div>
        )}

        {tab === 'prices' && (
          <div role="tabpanel">
            {renderState(optionsState, options.length === 0, 'لا توجد باقات في الكتالوج حالياً.', loadOptions) ?? (
              <div className="grid grid-cols-3 gap-2 arrive-group">
                {options.map((option) => {
                  const isCurrent = option.id === garage.packageId;
                  return (
                    <div
                      key={option.id}
                      className={`rounded-2xl border-2 p-3 flex flex-col items-center text-center ${
                        isCurrent
                          ? 'bg-slate-900 border-amber-400 text-white'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <span className="min-h-[22px] flex items-center">
                        {isCurrent && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-400 text-slate-900">
                            {'✓ باقتك'}
                          </span>
                        )}
                      </span>
                      <div className="mt-1 text-sm font-black">{option.name}</div>
                      <div className="mt-2 text-2xl font-black tabular-nums leading-none">{formatNumberAr(option.priceEgp)}</div>
                      <div className={`mt-1 text-[11px] font-bold ${isCurrent ? 'text-slate-300' : 'text-slate-500 dark:text-slate-400'}`}>
                        {'ج.م'}
                      </div>
                      <div className={`mt-1 text-[11px] font-bold ${isCurrent ? 'text-slate-300' : 'text-slate-400 dark:text-slate-500'}`}>
                        {`${formatNumberAr(option.days)} يوم`}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {(walletNumber || adminPhone || referrer?.phone) && (
              <div className="mt-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4">
                <h4 className="text-sm font-black text-slate-900 dark:text-white mb-2">{'إزاي تجدد باقتك؟'}</h4>
                {walletNumber && (
                  <p className="text-xs font-bold text-slate-600 dark:text-slate-300 mb-2">
                    {'رقم المحفظة: '}
                    <span className="font-mono font-black" dir="ltr">{walletNumber}</span>
                  </p>
                )}
                <ol className="text-xs font-bold text-slate-600 dark:text-slate-300 space-y-1.5 list-decimal pr-5">
                  <li>{'حوّل مبلغ الباقة اللي عايزها على رقم المحفظة.'}</li>
                  <li>
                    {referrer?.phone ? (
                      <span>
                        {`كلم ${referrer.name} (المندوب) على `}
                        <span className="font-mono" dir="ltr">{referrer.phone}</span>
                      </span>
                    ) : adminPhone ? (
                      <span>
                        {'كلم الأدمن على '}
                        <span className="font-mono" dir="ltr">{adminPhone}</span>
                      </span>
                    ) : (
                      'كلم مندوبك أو الأدمن لتجديد الباقة.'
                    )}
                  </li>
                </ol>
              </div>
            )}
          </div>
        )}

        {tab === 'history' && (
          <div role="tabpanel">
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <div className="text-sm font-black text-slate-500 dark:text-slate-400 pb-2 mb-3 border-b-2 border-dashed border-slate-200 dark:border-slate-700">
                {'مرات الشحن السابقة'}
              </div>
              {renderState(salesState, sales.length === 0, 'لسه مفيش باقة مفعّلة للجراج ده.', loadSales) ?? (
                <ul className="arrive-group space-y-3">
                  {sales.map((sale, index) => (
                    <li
                      key={sale.id}
                      className={`flex items-center justify-between gap-3 rounded-xl border p-3 ${
                        index === 0
                          ? 'bg-emerald-50 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-900'
                          : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-black text-slate-900 dark:text-slate-100">{formatDate(sale.createdAt)}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          {`${sale.packageName || 'باقة'} · ${formatNumberAr(sale.days)} يوم`}
                        </div>
                      </div>
                      <span
                        className={`text-base font-black tabular-nums shrink-0 ${
                          index === 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {`${formatNumberAr(sale.priceEgp)} ج.م`}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
});
