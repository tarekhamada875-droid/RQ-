/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { soundManager } from '../../utils/sounds';
import {
  launchRenewalCoinFlight,
  sweepAllRenewalCoins,
  RENEWAL_COIN_COUNT,
} from './renewalCoinFlight';
import {
  garageService,
  type GaragePackageOption,
  type GaragePackageSale,
  type GarageReferrer,
} from '../../services/garageService';
import { AR_DAY, safeDate } from '../../utils/dates';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useSystemConfig } from '../../hooks/useSystemConfig';
import { formatNumberAr } from '../../utils/money';
import { normalizePhone } from '../../utils/plates';
import { GarageRenewalReceipt } from './GarageRenewalReceipt';
import type { Garage } from '../../types';

interface GaragePackagesViewProps {
  garage: Garage;
  onClose: () => void;
}

type PackagesTab = 'prices' | 'history';
type LoadState = 'loading' | 'error' | 'ready';

const formatDate = (timestamp: unknown) =>
  safeDate(timestamp).toLocaleDateString('ar-EG', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

const TABS: { id: PackagesTab; label: string }[] = [
  { id: 'prices', label: 'الأسعار' },
  { id: 'history', label: 'السجل' },
];

const packageLabel = (option: GaragePackageOption) => {
  const days = formatNumberAr(option.days);
  if (option.name.includes(days) || option.name.includes(String(option.days))) return option.name;
  return `${days} ${AR_DAY(option.days)}`;
};

export const GaragePackagesView = memo(({ garage, onClose }: GaragePackagesViewProps) => {
  const [tab, setTab] = useState<PackagesTab>('prices');
  const [options, setOptions] = useState<GaragePackageOption[]>([]);
  const [optionsState, setOptionsState] = useState<LoadState>('loading');
  const [sales, setSales] = useState<GaragePackageSale[]>([]);
  const [salesState, setSalesState] = useState<LoadState>('loading');
  const [referrer, setReferrer] = useState<GarageReferrer | null>(null);
  const [selectedPackageId, setSelectedPackageId] = useState<string | null>(null);
  const [selectionPulse, setSelectionPulse] = useState(0);
  const [comparisonActive, setComparisonActive] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingFlightRef = useRef<HTMLElement | null>(null);
  const selectedOptionRef = useRef<GaragePackageOption | null>(null);
  const autoFlightPlayedRef = useRef(false);
  const flightIdRef = useRef(0);
  const systemConfig = useSystemConfig();

  useBodyScrollLock();

  const selectedOption = options.find((option) => option.id === selectedPackageId) ?? options[0] ?? null;
  selectedOptionRef.current = selectedOption;
  const walletNumber = normalizePhone(systemConfig?.paymentWalletNumber ?? '');
  const adminPhone = normalizePhone(systemConfig?.supportPhone ?? '');
  const receiptReady = Boolean(selectedOption && (walletNumber || adminPhone || referrer?.phone));
  const selectionReady = selectedPackageId !== null && selectedOption?.id === selectedPackageId;

  const playFlight = useCallback((sourceEl: HTMLElement, option: GaragePackageOption) => {
    const slot = rootRef.current?.querySelector<HTMLElement>('[data-renewal-price-slot]');
    if (!slot) return;
    const flightId = ++flightIdRef.current;
    const source = sourceEl.getBoundingClientRect();
    const target = slot.getBoundingClientRect();
    setComparisonActive(true);
    const handle = launchRenewalCoinFlight({
      source: { top: source.top, left: source.left, width: source.width, height: source.height },
      target: { top: target.top, left: target.left, width: target.width, height: target.height },
      onBeat: (landedCount) => {
        const amount = landedCount === 0 ? 0 : Math.round((option.priceEgp * landedCount) / RENEWAL_COIN_COUNT);
        slot.textContent = formatNumberAr(amount);
        if (landedCount === RENEWAL_COIN_COUNT) {
          slot.classList.add('renewal-price-landed', 'renewal-price-pop');
          window.setTimeout(() => {
            if (flightIdRef.current === flightId) slot.classList.remove('renewal-price-landed', 'renewal-price-pop');
          }, 380);
        }
      },
    });
    if (!handle) {
      slot.textContent = formatNumberAr(option.priceEgp);
      setComparisonActive(false);
      return;
    }
    void handle.landed.then(() => {
      if (flightIdRef.current === flightId) setComparisonActive(false);
    });
  }, []);

  const selectOption = useCallback((option: GaragePackageOption, card: HTMLElement) => {
    autoFlightPlayedRef.current = true;
    soundManager.play('kalimba');
    pendingFlightRef.current = card.querySelector<HTMLElement>('[data-pkg-price]');
    setSelectedPackageId(option.id);
    setSelectionPulse((pulse) => pulse + 1);
  }, []);

  const replayFlight = useCallback(() => {
    const option = selectedOptionRef.current;
    const sourceEl = rootRef.current?.querySelector<HTMLElement>('[aria-pressed="true"] [data-pkg-price]');
    if (!option || !sourceEl) return;
    soundManager.play('kalimba');
    playFlight(sourceEl, option);
  }, [playFlight]);

  useEffect(() => {
    const sourceEl = pendingFlightRef.current;
    pendingFlightRef.current = null;
    const option = selectedOptionRef.current;
    if (sourceEl && option) playFlight(sourceEl, option);
  }, [selectionPulse, playFlight]);

  useEffect(() => {
    if (autoFlightPlayedRef.current || !receiptReady || !selectionReady || !selectedOption) return;
    const sourceEl = rootRef.current?.querySelector<HTMLElement>('[aria-pressed="true"] [data-pkg-price]');
    if (!sourceEl) return;
    autoFlightPlayedRef.current = true;
    playFlight(sourceEl, selectedOption);
  }, [receiptReady, selectionReady, selectedOption, playFlight]);

  useEffect(() => () => {
    flightIdRef.current += 1;
    sweepAllRenewalCoins();
  }, []);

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

  useEffect(() => {
    if (options.length === 0) return;
    setSelectedPackageId((current) => {
      if (current && options.some((option) => option.id === current)) return current;
      return options.find((option) => option.id === garage.packageId)?.id ?? options[0].id;
    });
  }, [options, garage.packageId]);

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
            className="mt-3 min-h-11 px-5 rounded-xl bg-[#0d1722] text-[#74e38c] font-black text-sm outline-none"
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
    <div className="fixed inset-0 z-[100] flex justify-center bg-[#f3eee5] dark:bg-slate-950 screen-slide" dir="rtl">
      <div ref={rootRef} className="relative flex h-full w-full max-w-[480px] flex-col overflow-hidden border-x border-[rgba(13,23,34,0.08)] bg-[#f3eee5] pt-safe px-safe dark:bg-slate-950">
        <header className="relative z-40 w-full shrink-0 border-b border-[#0d1722] bg-[#0d1722] px-4 py-3">
          <div className="flex w-full items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="tactile-press touch-manipulation flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] border border-[#74e38c]/40 bg-white/10 text-[#74e38c] outline-none"
              aria-label="الرجوع"
              title="رجوع"
            >
              <ChevronRight className="h-[18px] w-[18px] stroke-[2.8] text-[#74e38c]" />
            </button>
            <h1 className="text-lg font-extrabold leading-tight tracking-[-0.25px] text-white">{'الباقات'}</h1>
          </div>
        </header>

        <main className="custom-scrollbar stable-scrollbar min-h-0 w-full flex-1 overflow-y-auto overflow-x-hidden p-4 pb-6">
          <div className="mb-4 grid grid-cols-2 gap-1 rounded-2xl border border-[rgba(13,23,34,0.22)] bg-white p-1" role="tablist" aria-label="الباقات">
            {TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={`tactile-press touch-manipulation rounded-xl py-2.5 text-[13.5px] font-bold outline-none ${
                  tab === item.id ? 'bg-[#0d1722] text-white' : 'text-[#55616d] dark:text-slate-400'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {tab === 'prices' && (
            <div role="tabpanel" className="min-h-0">
              {renderState(optionsState, options.length === 0, 'لا توجد باقات في الكتالوج حالياً.', loadOptions) ?? (
                <>
                  <div className="packages arrive-group pt-1" data-packages-grid>
                    {options.map((option) => {
                      const isCurrent = option.id === garage.packageId;
                      const isSelected = option.id === selectedOption?.id;
                      return (
                        <button
                          type="button"
                          key={option.id}
                          data-package-card
                          data-package-id={option.id}
                          aria-pressed={isSelected}
                          onClick={(event) => selectOption(option, event.currentTarget)}
                          className={`package tactile-press touch-manipulation relative flex flex-col items-center gap-2 overflow-hidden rounded-[20px] border-[1.5px] px-3 pb-4 pt-7 text-center ${
                            isSelected
                              ? `bg-[#0d1722] text-white ${option.golden ? 'border-amber-400' : 'border-[#74e38c]'}`
                              : option.golden
                                ? 'border-amber-400 bg-gradient-to-br from-amber-50 via-yellow-50 to-amber-100 text-[#0d1722] shadow-[0_4px_12px_rgba(13,23,34,0.16)]'
                                : 'border-[rgba(13,23,34,0.22)] bg-white text-[#0d1722] shadow-[0_4px_12px_rgba(13,23,34,0.16)]'
                          } ${comparisonActive && !isSelected ? 'compare' : ''}`}
                        >
                          {isCurrent && (
                            <span className="absolute top-2 whitespace-nowrap rounded-full bg-[#74e38c] px-2 py-0.5 text-[10px] font-extrabold text-[#0d1722]">
                              {'✓ باقتك'}
                            </span>
                          )}
                          <span className="mt-1 text-[13px] font-bold leading-relaxed">{packageLabel(option)}</span>
                          <span className="inline-flex items-baseline justify-center gap-1">
                            <span
                              className={`text-[27px] font-extrabold leading-none tabular-nums ${option.golden && !isSelected ? 'bg-gradient-to-b from-amber-500 via-yellow-500 to-amber-600 bg-clip-text text-transparent' : ''}`}
                              data-pkg-price
                            >
                              {formatNumberAr(option.priceEgp)}
                            </span>{' '}
                            <span className={`text-[11px] font-semibold ${isSelected ? 'text-[#bdd0df]' : 'text-[#65717e]'}`}>{'ج.م'}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  {selectedOption && (walletNumber || adminPhone || referrer?.phone) && (
                    <GarageRenewalReceipt
                      option={selectedOption}
                      walletNumber={walletNumber}
                      adminPhone={adminPhone}
                      referrer={referrer}
                      onReplay={replayFlight}
                    />
                  )}
                </>
              )}
            </div>
          )}

          {tab === 'history' && (
            <div role="tabpanel">
              <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
                <div className="mb-3 border-b-2 border-dashed border-slate-200 pb-2 text-sm font-black text-slate-500 dark:border-slate-700 dark:text-slate-400">
                  {'مرات الشحن السابقة'}
                </div>
                {renderState(salesState, sales.length === 0, 'لسه مفيش باقة مفعّلة للجراج ده.', loadSales) ?? (
                  <ul className="arrive-group space-y-3">
                    {sales.map((sale, index) => (
                      <li
                        key={sale.id}
                        className={`flex items-center justify-between gap-3 rounded-xl border p-3 ${
                          index === 0
                            ? 'border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/30'
                            : 'border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/50'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-black text-slate-900 dark:text-slate-100">{formatDate(sale.createdAt)}</div>
                          <div className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                            {`${sale.packageName || 'باقة'} · ${formatNumberAr(sale.days)} يوم`}
                          </div>
                        </div>
                        <span
                          className={`shrink-0 text-base font-black tabular-nums ${
                            index === 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-600 dark:text-slate-300'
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
    </div>
  );
});
