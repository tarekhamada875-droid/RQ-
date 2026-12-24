/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Phone } from 'lucide-react';
import type { GaragePackageOption, GarageReferrer } from '../../services/garageService';
import { formatNumberAr } from '../../utils/money';
import { PackagePriceFlightController, type PackagePriceFlightRequest } from './packagePriceFlight';

interface GarageRenewalReceiptProps {
  option: GaragePackageOption;
  walletNumber: string;
  adminPhone: string;
  referrer: GarageReferrer | null;
  flightRequest?: PackagePriceFlightRequest | null;
}

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

const toArabicDigits = (value: string) =>
  value.replace(/\d/g, (digit) => ARABIC_DIGITS[Number(digit)]);

const phoneGroups = (value: string) => {
  const digits = value.replace(/\D/g, '');
  return (digits.match(/.{1,3}/g) ?? []).map(toArabicDigits);
};

const PhoneGroups = ({ value, large = false }: { value: string; large?: boolean }) => {
  const groups = phoneGroups(value);
  if (groups.length === 0) return <span>—</span>;

  return (
    <span
      dir="ltr"
      style={{ unicodeBidi: 'isolate' }}
      className={`inline-flex items-center justify-center font-extrabold tracking-wide text-[#0d1722] ${large ? 'text-[27px] leading-none' : 'text-[16px]'}`}
    >
      {groups.map((group, index) => (
        <span key={index} className="inline-flex items-center">
          {index > 0 && (
            <span
              aria-hidden="true"
              className={`mx-2 rounded-full bg-[#93a198] ${large ? 'h-[2.5px] w-3' : 'h-0.5 w-2'}`}
            />
          )}
          <span>{group}</span>
        </span>
      ))}
    </span>
  );
};

const DoubleChevron = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="12 6 6 12 12 18" />
    <polyline points="19 6 13 12 19 18" />
  </svg>
);

export const GarageRenewalReceipt = ({
  option,
  walletNumber,
  adminPhone,
  referrer,
  flightRequest = null,
}: GarageRenewalReceiptProps) => {
  const contactPhone = referrer?.phone || adminPhone;
  const contactLabel = referrer ? 'رقم المندوب' : 'رقم الإدارة';
  const step2Label = referrer ? 'اتصل بمندوبك للتفعيل' : 'اتصل بالإدارة للتفعيل';
  const dialablePhone = contactPhone.replace(/\D/g, '');
  const priceRef = useRef<HTMLElement>(null);
  const arrowTrackRef = useRef<HTMLSpanElement>(null);
  const flightControllerRef = useRef<PackagePriceFlightController | null>(null);
  const landTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [flyingPriceOptionId, setFlyingPriceOptionId] = useState<string | null>(null);
  const [landedPriceOptionId, setLandedPriceOptionId] = useState<string | null>(null);

  useLayoutEffect(() => {
    const track = arrowTrackRef.current;
    if (!track) return;
    const syncTrackShift = () => {
      const width = track.clientWidth;
      if (width > 12) track.style.setProperty('--track-shift', `-${Math.round(width - 12)}px`);
    };
    syncTrackShift();
    window.addEventListener('resize', syncTrackShift);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(syncTrackShift) : null;
    observer?.observe(track);
    return () => {
      window.removeEventListener('resize', syncTrackShift);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => () => {
    flightControllerRef.current?.destroy();
    flightControllerRef.current = null;
    if (landTimerRef.current) clearTimeout(landTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    if (landTimerRef.current) {
      clearTimeout(landTimerRef.current);
      landTimerRef.current = null;
    }
    setFlyingPriceOptionId(null);
    setLandedPriceOptionId(null);
    if (!flightRequest || flightRequest.optionId !== option.id) return;
    const target = priceRef.current;
    if (!target) return;
    let active = true;
    if (!flightControllerRef.current) flightControllerRef.current = new PackagePriceFlightController();
    setFlyingPriceOptionId(option.id);
    const handle = flightControllerRef.current.launch(flightRequest, target, () => {
      if (!active) return;
      setFlyingPriceOptionId((current) => current === option.id ? null : current);
      setLandedPriceOptionId(option.id);
      if (landTimerRef.current) clearTimeout(landTimerRef.current);
      landTimerRef.current = setTimeout(() => {
        setLandedPriceOptionId((current) => current === option.id ? null : current);
        landTimerRef.current = null;
      }, 380);
    });
    if (!handle) {
      setFlyingPriceOptionId((current) => current === option.id ? null : current);
      return;
    }
    return () => {
      active = false;
      handle.sweep();
      if (landTimerRef.current) {
        clearTimeout(landTimerRef.current);
        landTimerRef.current = null;
      }
    };
  }, [flightRequest, option.id]);

  const priceIsFlying = flyingPriceOptionId === option.id;
  const priceIsLanded = landedPriceOptionId === option.id;

  return (
    <section
      aria-label="تجديد الباقة"
      className="arrive-in mt-5 rounded-[26px] border-[1.5px] border-[#dde3de] bg-white px-5 pt-6 pb-[22px] shadow-[0_10px_24px_-12px_rgba(13,23,34,0.12)]"
    >
      <div className="text-center">
        <p className="text-[11.5px] font-bold text-[#65717e]">{'رقم المحفظة للتحويل'}</p>
        <div className="mt-3 rounded-[18px] border border-[#d7dfd9] bg-[#f6f9f6] px-3.5 py-[17px] text-center">
          <PhoneGroups value={walletNumber} large />
        </div>
      </div>

      <div className="relative -mx-5 my-5 border-t-[1.5px] border-dashed border-[#d3dbd5]">
        <span className="absolute -right-2.5 -top-2.5 h-5 w-5 rounded-full border-[1.5px] border-[#dde3de] bg-[#f3f5f3]" />
        <span className="absolute -left-2.5 -top-2.5 h-5 w-5 rounded-full border-[1.5px] border-[#dde3de] bg-[#f3f5f3]" />
      </div>

      <div className="relative grid grid-cols-2 items-start text-center" dir="rtl">
        <div className="renewal-step renewal-step-one flex flex-col items-center gap-2 text-[12.5px] font-bold leading-relaxed text-[#0d1722]">
          <span className="step-number grid h-[38px] w-[38px] place-items-center rounded-full bg-[#0d1722] text-[13px] font-extrabold text-[#74e38c]">{'١'}</span>
          <span className="step-label">
            {'حوّل '}
            <strong
              key={option.id}
              ref={priceRef}
              data-renewal-step-one-price="true"
              data-renewal-price-slot="true"
              className={`step-price-slot arrive-in font-extrabold text-[#12783c] ${priceIsLanded ? 'landed' : ''}`}
              style={{ opacity: priceIsFlying ? 0 : 1, animation: priceIsFlying ? 'none' : undefined }}
            >
              {`${formatNumberAr(option.priceEgp)} ج.م`}
            </strong>
            {' للمحفظة'}
          </span>
        </div>
        <span
          ref={arrowTrackRef}
          data-renewal-arrow-track="true"
          className="renewal-arrow-track pointer-events-none"
          aria-hidden="true"
        >
          <span className="renewal-arrow renewal-arrow-1">
            <DoubleChevron />
          </span>
          <span className="renewal-arrow renewal-arrow-2">
            <DoubleChevron />
          </span>
        </span>
        <div className="renewal-step renewal-step-two flex flex-col items-center gap-2 text-[12.5px] font-bold leading-relaxed text-[#0d1722]">
          <span className="step-number grid h-[38px] w-[38px] place-items-center rounded-full bg-[#74e38c] text-[13px] font-extrabold text-[#0d1722]">{'٢'}</span>
          <span className="step-label">{step2Label}</span>
        </div>
      </div>

      {contactPhone ? (
        <div className="mt-5 flex items-center justify-between gap-3 border-t border-[#e5ebe6] pt-4">
          <div>
            <p className="text-[11.5px] font-bold text-[#65717e]">{contactLabel}</p>
            <div className="mt-1">
              <PhoneGroups value={contactPhone} />
            </div>
          </div>
          <a
            href={`tel:${dialablePhone}`}
            className="tactile-press touch-manipulation inline-flex shrink-0 items-center gap-2 rounded-[13px] bg-[#0d1722] px-4 py-2.5 text-[12.5px] font-extrabold text-white"
          >
            <Phone className="h-3.5 w-3.5 text-[#74e38c]" />
            <span>اتصال</span>
          </a>
        </div>
      ) : (
        <p className="mt-5 border-t border-[#e5ebe6] pt-4 text-xs font-bold text-[#65717e]">
          {'كلم مندوبك أو الأدمن لتجديد الباقة.'}
        </p>
      )}
    </section>
  );
};
