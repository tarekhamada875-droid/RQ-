/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, Phone } from 'lucide-react';
import type { GaragePackageOption, GarageReferrer } from '../../services/garageService';
import { formatNumberAr } from '../../utils/money';
import { launchPackagePriceFlight, type PackagePriceFlightRequest } from './packagePriceFlight';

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
  const [flyingPriceOptionId, setFlyingPriceOptionId] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!flightRequest || flightRequest.optionId !== option.id) {
      setFlyingPriceOptionId((current) => current === option.id ? null : current);
      return;
    }
    const target = priceRef.current;
    if (!target) return;
    const handle = launchPackagePriceFlight(flightRequest, target);
    if (!handle) {
      setFlyingPriceOptionId((current) => current === option.id ? null : current);
      return;
    }
    setFlyingPriceOptionId(option.id);
    let active = true;
    void handle.landed.then(() => {
      if (active) setFlyingPriceOptionId((current) => current === option.id ? null : current);
    });
    return () => {
      active = false;
      handle.sweep();
    };
  }, [flightRequest, option.id]);

  const priceIsFlying = flyingPriceOptionId === option.id;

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

      <div className="grid grid-cols-[1fr_30px_1fr] items-start gap-1 text-center">
        <div className="flex flex-col items-center gap-2 text-[12.5px] font-bold leading-relaxed text-[#0d1722]">
          <span className="grid h-8 w-8 place-items-center rounded-full bg-[#0d1722] text-[13px] font-extrabold text-[#74e38c]">{'١'}</span>
          <span>
            {'حوّل '}
            <strong
              key={option.id}
              ref={priceRef}
              data-renewal-step-one-price="true"
              className={`font-extrabold text-[#12783c] ${priceIsFlying ? '' : 'arrive-in'}`}
              style={{ opacity: priceIsFlying ? 0 : 1 }}
            >
              {`${formatNumberAr(option.priceEgp)} ج.م`}
            </strong>
            {' للمحفظة'}
          </span>
        </div>
        <span className="renewal-arrow-track pointer-events-none mt-3 flex h-3 justify-center text-[#12783c]" aria-hidden="true">
          <span className="renewal-arrow">
            <ArrowLeft className="h-3 w-6" />
          </span>
          <span className="renewal-arrow renewal-arrow-delayed">
            <ArrowLeft className="h-3 w-6" />
          </span>
        </span>
        <div className="flex flex-col items-center gap-2 text-[12.5px] font-bold leading-relaxed text-[#0d1722]">
          <span className="grid h-8 w-8 place-items-center rounded-full bg-[#74e38c] text-[13px] font-extrabold text-[#0d1722]">{'٢'}</span>
          <span>{step2Label}</span>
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
