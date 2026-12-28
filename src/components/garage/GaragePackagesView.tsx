/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Star } from 'lucide-react';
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
import { safeDate } from '../../utils/dates';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useSystemConfig } from '../../hooks/useSystemConfig';
import { formatNumberAr } from '../../utils/money';
import { normalizePhone } from '../../utils/plates';
import { GarageRenewalReceipt } from './GarageRenewalReceipt';
import { useScaleToFit } from './useScaleToFit';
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

/**
 * The garage's packages page ("الباقات" — view-only, owner pick 2026-12-20):
 * two tabs — the price catalog and purchase history. The «باقتي» days-left
 * tab was removed entirely at owner request 2026-12-26 (redundant with the
 * dashboard subscription card); the page now opens directly on prices.
 * Garage owners cannot charge packages themselves (admin/delegate do that),
 * so there are deliberately no charge actions here. The owner-requested
 * renewal-page motion uses transform/opacity only: no will-change, no
 * backdrop blur, or color/layout animations. The repeating motion is the
 * renewal-arrow flow; the one-shot extras (owner pick 2026-12-26, ported
 * from the owner's prototype) are the 5-coin price flight into the step-1
 * slot (./renewalCoinFlight.ts) and the kalimba tap cue (soundManager
 * 'kalimba').
 */
export const GaragePackagesView = memo(({ garage, onClose }: GaragePackagesViewProps) => {
  const [tab, setTab] = useState<PackagesTab>('prices');
  const [options, setOptions] = useState<GaragePackageOption[]>([]);
  const [optionsState, setOptionsState] = useState<LoadState>('loading');
  const [sales, setSales] = useState<GaragePackageSale[]>([]);
  const [salesState, setSalesState] = useState<LoadState>('loading');
  const [referrer, setReferrer] = useState<GarageReferrer | null>(null);
  const [selectedPackageId, setSelectedPackageId] = useState<string | null>(null);
  // The one-shot 5-coin flight (owner pick 2026-12-26): tapping a card plays
  // the kalimba cue and flies 5 coins from the card's price to the step-1
  // slot. The source element is captured at tap time; the flight starts in
  // the effect below, after React commits the newly selected receipt.
  const rootRef = useRef<HTMLDivElement>(null);
  const { outerRef: gridOuterRef, innerRef: gridInnerRef } = useScaleToFit();
  const pendingFlightRef = useRef<{ sourceEl: HTMLElement } | null>(null);
  // The pulse (not the option id) marks owner taps — re-tapping the same
  // card replays the flight, exactly like the prototype.
  const [selectionPulse, setSelectionPulse] = useState(0);
  const systemConfig = useSystemConfig();

  useBodyScrollLock();

  const selectOption = useCallback((option: GaragePackageOption, card: HTMLElement) => {
    soundManager.play('kalimba');
    const priceEl = card.querySelector<HTMLElement>('[data-pkg-price]');
    pendingFlightRef.current = priceEl ? { sourceEl: priceEl } : null;
    setSelectedPackageId(option.id);
    setSelectionPulse((pulse) => pulse + 1);
  }, []);

  useEffect(() => {
    const pending = pendingFlightRef.current;
    pendingFlightRef.current = null;
    if (!pending || !selectedOption) return;
    const slot = rootRef.current?.querySelector<HTMLElement>('[data-renewal-price-slot]');
    if (!slot) return; // no wallet/contact configured → receipt hidden → cue only
    const price = selectedOption.priceEgp;
    const source = pending.sourceEl.getBoundingClientRect();
    const target = slot.getBoundingClientRect();
    launchRenewalCoinFlight({
      source: { top: source.top, left: source.left, width: source.width, height: source.height },
      target: { top: target.top, left: target.left, width: target.width, height: target.height },
      onBeat: (landedCount) => {
        const amount = landedCount === 0 ? 0 : Math.round((price * landedCount) / RENEWAL_COIN_COUNT);
        slot.textContent = formatNumberAr(amount);
        if (landedCount === RENEWAL_COIN_COUNT) {
          slot.classList.add('renewal-price-landed', 'renewal-price-pop');
          window.setTimeout(() => slot.classList.remove('renewal-price-landed', 'renewal-price-pop'), 380);
        }
      },
    });
    // Deps intentionally narrow: only owner taps (the pulse) launch flights;
    // option identity inside comes from the same committed render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionPulse]);

  useEffect(() => () => sweepAllRenewalCoins(), []);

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

  const walletNumber = normalizePhone(systemConfig?.paymentWalletNumber ?? '');
  const adminPhone = normalizePhone(systemConfig?.supportPhone ?? '');
  const selectedOption = options.find((option) => option.id === selectedPackageId) ?? options[0] ?? null;

  // Owner request: when the garage owner opens this page, play the renewal
  // coin flight once automatically, from their current package. Guarded by a
  // ref so it plays only once per page open (not on every re-render). Waits
  // until the receipt and the selected card are actually rendered (the receipt
  // needs a wallet/contact configured).
  const autoFlightPlayedRef = useRef(false);
  const receiptReady = Boolean(selectedOption && (walletNumber || adminPhone || referrer?.phone));
  useEffect(() => {
    if (autoFlightPlayedRef.current || !receiptReady || !selectedOption) return;
    const slot = rootRef.current?.querySelector<HTMLElement>('[data-renewal-price-slot]');
    const sourceEl = rootRef.current?.querySelector<HTMLElement>('[aria-pressed="true"] [data-pkg-price]');
    if (!slot || !sourceEl) return;
    autoFlightPlayedRef.current = true;
    const price = selectedOption.priceEgp;
    const source = sourceEl.getBoundingClientRect();
    const target = slot.getBoundingClientRect();
    launchRenewalCoinFlight({
      source: { top: source.top, left: source.left, width: source.width, height: source.height },
      target: { top: target.top, left: target.left, width: target.width, height: target.height },
      onBeat: (landedCount) => {
        const amount = landedCount === 0 ? 0 : Math.round((price * landedCount) / RENEWAL_COIN_COUNT);
        slot.textContent = formatNumberAr(amount);
        if (landedCount === RENEWAL_COIN_COUNT) {
          slot.classList.add('renewal-price-landed', 'renewal-price-pop');
          window.setTimeout(() => slot.classList.remove('renewal-price-landed', 'renewal-price-pop'), 380);
        }
      },
    });
  }, [receiptReady, selectedOption]);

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
    <div ref={rootRef} className="fixed inset-0 bg-[#f3eee5] dark:bg-slate-950 z-[100] flex flex-col pt-safe px-safe overflow-hidden screen-slide" dir="rtl">
      <header className="relative bg-[#0d1722] border-b border-[#0d1722] px-4 py-3 z-40 w-full shrink-0">
        <div className="max-w-2xl mx-auto flex items-center gap-2.5 w-full">
          <button
            type="button"
            onClick={onClose}
            className="tactile-press touch-manipulation w-10 h-10 bg-white/10 border border-[#74e38c]/40 text-[#74e38c] rounded-[14px] flex items-center justify-center outline-none shrink-0"
            aria-label="الرجوع"
            title="رجوع"
          >
            <ChevronRight className="w-[18px] h-[18px] text-[#74e38c] stroke-[2.8]" />
          </button>
          <h1 className="text-lg font-extrabold text-white tracking-[-0.25px] leading-tight">{'الباقات'}</h1>
        </div>
      </header>

      <main className="flex-1 w-full max-w-2xl mx-auto p-4 sm:p-6 pb-4 overflow-hidden custom-scrollbar stable-scrollbar flex flex-col min-h-0">
        <div className="grid grid-cols-2 gap-1 bg-white border border-[rgba(13,23,34,0.22)] rounded-2xl p-1 mb-5 shrink-0" role="tablist" aria-label="الباقات">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`tactile-press touch-manipulation py-2.5 rounded-xl text-[13.5px] font-bold outline-none ${
                tab === item.id
                  ? 'bg-[#0d1722] text-white'
                  : 'text-[#55616d] dark:text-slate-400'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === 'prices' && (
          <div role="tabpanel" className="arrive-in flex-1 flex flex-col overflow-hidden min-h-0">
            {renderState(optionsState, options.length === 0, 'لا توجد باقات في الكتالوج حالياً.', loadOptions) ?? (
              <>
                <div ref={gridOuterRef} className="flex-1 min-h-0 overflow-hidden">
                <div ref={gridInnerRef} className="grid grid-cols-2 auto-rows-max gap-3 pt-1 arrive-group content-start origin-top">
                  {options.map((option) => {
                    const isCurrent = option.id === garage.packageId;
                    const isSelected = option.id === selectedOption?.id;
                    const showDaysSeparately =
                      !option.name.includes(formatNumberAr(option.days)) && !option.name.includes(String(option.days));
                    return (
                      <button
                        type="button"
                        key={option.id}
                        aria-pressed={isSelected}
                        onClick={(event) => selectOption(option, event.currentTarget)}
                        className={`tactile-press touch-manipulation relative overflow-hidden rounded-[20px] border-[1.5px] px-2 pb-[18px] pt-7 flex flex-col items-center gap-[7px] text-center ${
                          isSelected
                            ? `bg-[#0d1722] text-white ${option.golden ? 'border-amber-400' : 'border-[#74e38c]'}`
                            : option.golden
                              ? 'bg-gradient-to-br from-amber-50 via-yellow-50 to-amber-100 border-amber-400 text-[#0d1722] shadow-[0_4px_12px_rgba(13,23,34,0.16)]'
                              : 'bg-white border-[rgba(13,23,34,0.22)] text-[#0d1722] shadow-[0_4px_12px_rgba(13,23,34,0.16)]'
                        }`}
                      >
                        {isCurrent && (
                          <span className="absolute top-2 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-[#74e38c] text-[#0d1722] whitespace-nowrap">
                            {'✓ باقتك'}
                          </span>
                        )}
                        <span className="mt-1 text-[12.5px] font-bold inline-flex items-center justify-center gap-1 max-w-full">
                          {option.golden && <Star className="w-3.5 h-3.5 text-amber-500 shrink-0" fill="currentColor" aria-hidden="true" />}
                          <span className="truncate min-w-0" title={option.name}>{option.name}</span>
                        </span>
                        <span className="inline-flex items-baseline justify-center gap-1">
                          <span className={`text-[27px] font-extrabold leading-none tabular-nums ${option.golden ? 'bg-gradient-to-b from-amber-500 via-yellow-500 to-amber-600 bg-clip-text text-transparent' : ''}`} data-pkg-price>{formatNumberAr(option.priceEgp)}</span>{' '}
                          <span className={`text-[11px] font-semibold ${isSelected ? 'text-[#bdd0df]' : 'text-[#65717e]'}`}>{'ج.م'}</span>
                        </span>
                        <span
                          className={`text-[11px] font-semibold leading-relaxed ${isSelected ? 'text-[#bdd0df]' : 'text-[#65717e]'}`}
                          aria-hidden={showDaysSeparately ? undefined : true}
                        >
                          {showDaysSeparately ? `${formatNumberAr(option.days)} يوم` : '\u00a0'}
                        </span>
                      </button>
                    );
                  })}
                </div>
                </div>
                {selectedOption && (walletNumber || adminPhone || referrer?.phone) && (
                  <div className="shrink-0">
                    <GarageRenewalReceipt
                      option={selectedOption}
                      walletNumber={walletNumber}
                      adminPhone={adminPhone}
                      referrer={referrer}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tab === 'history' && (
          <div role="tabpanel" className="flex-1 overflow-y-auto min-h-0">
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
