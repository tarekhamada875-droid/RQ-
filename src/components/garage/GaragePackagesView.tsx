/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { soundManager } from '../../utils/sounds';
import { launchRenewalPriceTagFlight, sweepRenewalPriceTagFlight } from './renewalPriceFlight';
import {
  garageService,
  type GaragePackageOption,
  type GaragePackageSale,
  type GarageReferrer,
} from '../../services/garageService';
import { AR_DAY, safeDate } from '../../utils/dates';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';
import { useSystemConfig } from '../../hooks/useSystemConfig';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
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

const packageLabel = (option: GaragePackageOption) =>
  `${formatNumberAr(option.days)} ${AR_DAY(option.days)}`;

const flightRect = (rect: DOMRect) => ({
  top: rect.top,
  left: rect.left,
  width: rect.width,
  height: rect.height,
});

export const GaragePackagesView = memo(({ garage, onClose }: GaragePackagesViewProps) => {
  const [tab, setTab] = useState<PackagesTab>('prices');
  const [options, setOptions] = useState<GaragePackageOption[]>([]);
  const [optionsState, setOptionsState] = useState<LoadState>('loading');
  const [sales, setSales] = useState<GaragePackageSale[]>([]);
  const [salesState, setSalesState] = useState<LoadState>('loading');
  const [salesHasMore, setSalesHasMore] = useState(false);
  const [salesNextCursor, setSalesNextCursor] = useState<string | null>(null);
  const [salesLoadingMore, setSalesLoadingMore] = useState(false);
  const [salesLoadMoreError, setSalesLoadMoreError] = useState<'offline' | 'error' | null>(null);
  const [referrer, setReferrer] = useState<GarageReferrer | null>(null);
  const [selectedPackageId, setSelectedPackageId] = useState<string | null>(null);
  const [selectionPulse, setSelectionPulse] = useState(0);
  const [displayedPrice, setDisplayedPrice] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingFlightRef = useRef<{ source: HTMLElement; option: GaragePackageOption } | null>(null);
  const displayedOptionIdRef = useRef<string | null>(null);
  const flyingOptionIdRef = useRef<string | null>(null);
  const flightIdRef = useRef(0);
  const salesLoadingMoreRef = useRef(false);
  const systemConfig = useSystemConfig();
  const { isOnline } = useOnlineStatus();

  useBodyScrollLock();

  const selectedOption = options.find((option) => option.id === selectedPackageId) ?? options[0] ?? null;
  const walletNumber = normalizePhone(systemConfig?.paymentWalletNumber ?? '');
  const adminPhone = normalizePhone(systemConfig?.supportPhone ?? '');

  const playFlight = useCallback((sourceEl: HTMLElement, option: GaragePackageOption) => {
    const slot = rootRef.current?.querySelector<HTMLElement>('[data-renewal-price-slot]');
    if (!slot) {
      displayedOptionIdRef.current = option.id;
      flyingOptionIdRef.current = null;
      setDisplayedPrice(option.priceEgp);
      return;
    }

    const flightId = ++flightIdRef.current;
    flyingOptionIdRef.current = option.id;
    soundManager.play('kalimba');
    launchRenewalPriceTagFlight({
      source: flightRect(sourceEl.getBoundingClientRect()),
      target: flightRect(slot.getBoundingClientRect()),
      label: formatNumberAr(option.priceEgp),
      onLand: () => {
        if (flightIdRef.current !== flightId) return;
        flyingOptionIdRef.current = null;
        displayedOptionIdRef.current = option.id;
        setDisplayedPrice(option.priceEgp);
      },
    });
  }, []);

  const selectOption = useCallback((option: GaragePackageOption, card: HTMLElement) => {
    const source = card.querySelector<HTMLElement>('[data-pkg-price]');
    if (!source) return;
    flyingOptionIdRef.current = option.id;
    pendingFlightRef.current = { source, option };
    setSelectedPackageId(option.id);
    setSelectionPulse((pulse) => pulse + 1);
  }, []);

  useEffect(() => {
    if (!selectedOption || flyingOptionIdRef.current === selectedOption.id) return;
    if (displayedOptionIdRef.current === selectedOption.id) {
      setDisplayedPrice(selectedOption.priceEgp);
      return;
    }
    displayedOptionIdRef.current = selectedOption.id;
    setDisplayedPrice(selectedOption.priceEgp);
  }, [selectedOption]);

  useEffect(() => {
    const pending = pendingFlightRef.current;
    pendingFlightRef.current = null;
    if (pending) playFlight(pending.source, pending.option);
  }, [selectionPulse, playFlight]);

  useEffect(() => () => {
    flightIdRef.current += 1;
    flyingOptionIdRef.current = null;
    sweepRenewalPriceTagFlight();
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
    setSalesLoadMoreError(null);
    salesLoadingMoreRef.current = false;
    setSalesLoadingMore(false);
    garageService
      .getMyPackageSales()
      .then((page) => {
        setSales(page.sales);
        setSalesHasMore(page.hasMore);
        setSalesNextCursor(page.nextCursor);
        setSalesState('ready');
      })
      .catch(() => setSalesState('error'));
  }, []);

  const loadMoreSales = useCallback(() => {
    if (!salesNextCursor || salesLoadingMoreRef.current) return;
    if (!isOnline) {
      setSalesLoadMoreError('offline');
      return;
    }
    salesLoadingMoreRef.current = true;
    setSalesLoadingMore(true);
    setSalesLoadMoreError(null);
    garageService
      .getMyPackageSales(salesNextCursor)
      .then((page) => {
        setSales((current) => [...current, ...page.sales]);
        setSalesHasMore(page.hasMore);
        setSalesNextCursor(page.nextCursor);
      })
      .catch(() => setSalesLoadMoreError(isOnline ? 'error' : 'offline'))
      .finally(() => {
        salesLoadingMoreRef.current = false;
        setSalesLoadingMore(false);
      });
  }, [isOnline, salesNextCursor]);

  useEffect(() => {
    if (isOnline) setSalesLoadMoreError(null);
  }, [isOnline]);

  useEffect(() => {
    loadOptions();
    loadSales();
    // View-only contact lookup for the current renewal receipt. The garage is
    // derived from the session; no delegate or payment identity is trusted
    // from the browser.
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
            <div key={item} className="h-20 rounded-2xl border border-slate-200 bg-white" />
          ))}
        </div>
      );
    }
    if (state === 'error') {
      return (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-8 text-center">
          <p className="font-bold text-rose-700">
            {isOnline ? 'مش قادرين نحمّل البيانات دلوقتي.' : 'انت أوفلاين. وصّل الإنترنت وحاول تاني.'}
          </p>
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
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white/60 px-5 py-10 text-center">
          <p className="text-sm font-bold text-slate-600">{emptyText}</p>
        </div>
      );
    }
    return null;
  };

  return (
    <div className="fixed inset-0 z-[100] flex justify-center bg-[#f3eee5] screen-slide" dir="rtl">
      <div ref={rootRef} className="packages-phone relative flex h-full w-full max-w-[480px] flex-col overflow-hidden border-x border-[rgba(13,23,34,0.08)] bg-[#f6f3ed] pt-safe px-safe">
        <header className="packages-header">
          <button
            type="button"
            onClick={onClose}
            className="packages-back tactile-press touch-manipulation"
            aria-label="الرجوع"
            title="رجوع"
          >
            <ChevronRight className="packages-back-icon" />
          </button>
          <h1 className="packages-title">{'الباقات'}</h1>
        </header>

        <div className="packages-tabs" role="tablist" aria-label="الباقات">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`packages-tab tactile-press touch-manipulation ${tab === item.id ? 'packages-tab-selected' : ''}`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === 'prices' ? (
          <div className="packages-prices-panel" role="tabpanel">
            <footer className="packages-tray">
              <div className="package-tray" data-packages-grid data-count={options.length}>
                {options.map((option) => {
                  const isSelected = option.id === selectedOption?.id;
                  return (
                    <button
                      type="button"
                      key={option.id}
                      data-package-card
                      data-package-id={option.id}
                      aria-pressed={isSelected}
                      onClick={(event) => selectOption(option, event.currentTarget)}
                      className={`package-chip tactile-press touch-manipulation ${isSelected ? 'package-chip-selected' : ''}`}
                    >
                      <span className="package-chip-duration">باقة {packageLabel(option)}</span>
                      <span className="package-chip-price" data-pkg-price>
                        {formatNumberAr(option.priceEgp)} ج
                      </span>
                    </button>
                  );
                })}
              </div>
            </footer>
            <main className="packages-feed">
              {renderState(optionsState, options.length === 0, 'لا توجد باقات في الكتالوج حالياً.', loadOptions) ?? (
                selectedOption ? (
                  <GarageRenewalReceipt
                    option={selectedOption}
                    displayedPrice={displayedPrice ?? selectedOption.priceEgp}
                    walletNumber={walletNumber}
                    adminPhone={adminPhone}
                    referrer={referrer}
                  />
                ) : null
              )}
            </main>
          </div>
        ) : (
          <main className="packages-history custom-scrollbar stable-scrollbar" role="tabpanel">
            <div className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="mb-3 border-b-2 border-dashed border-slate-200 pb-2 text-sm font-black text-slate-500">
                {'مرات الشحن السابقة'}
              </div>
              {renderState(salesState, sales.length === 0, 'لسه مفيش باقة مفعّلة للجراج ده.', loadSales) ?? (
                <>
                  <ul className="arrive-group space-y-3">
                    {sales.map((sale, index) => (
                      <li
                        key={sale.id}
                        className={`flex items-center justify-between gap-3 rounded-xl border p-3 ${
                          index === 0
                            ? 'border-emerald-200 bg-emerald-50'
                            : 'border-slate-200 bg-slate-50'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-black text-slate-900">{formatDate(sale.createdAt)}</div>
                          <div className="mt-0.5 text-xs text-slate-500">
                            {`${sale.packageName || 'باقة'} · ${formatNumberAr(sale.days)} يوم`}
                          </div>
                        </div>
                        <span
                          className={`shrink-0 text-base font-black tabular-nums ${
                            index === 0 ? 'text-emerald-600' : 'text-slate-600'
                          }`}
                        >
                          {`${formatNumberAr(sale.priceEgp)} ج.م`}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {salesHasMore && salesNextCursor && (
                    <div className="mt-4" data-history-pagination>
                      {salesLoadMoreError ? (
                        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-center" role="alert">
                          <p className="text-xs font-bold text-rose-700">
                            {!isOnline || salesLoadMoreError === 'offline'
                              ? 'انت أوفلاين. وصّل الإنترنت وحاول تاني.'
                              : 'تعذر تحميل باقي السجل. حاول تاني.'}
                          </p>
                          <button
                            type="button"
                            onClick={loadMoreSales}
                            className="mt-2 min-h-10 px-4 rounded-lg bg-[#0d1722] text-[#74e38c] text-xs font-black"
                          >
                            {'إعادة المحاولة'}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={loadMoreSales}
                          disabled={salesLoadingMore}
                          data-history-load-more
                          className="w-full min-h-11 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-black text-slate-700 disabled:opacity-60"
                        >
                          {salesLoadingMore ? 'جاري التحميل...' : 'حمّل المزيد'}
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </main>
        )}
      </div>
    </div>
  );
});
