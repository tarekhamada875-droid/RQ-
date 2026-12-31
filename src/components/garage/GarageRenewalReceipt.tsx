/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ArrowLeft, Phone } from 'lucide-react';
import type { GaragePackageOption, GarageReferrer } from '../../services/garageService';
import { formatNumberAr } from '../../utils/money';
import { normalizePhone } from '../../utils/plates';

interface GarageRenewalReceiptProps {
  option: GaragePackageOption;
  walletNumber: string;
  adminPhone: string;
  referrer: GarageReferrer | null;
  isCurrent: boolean;
  onReplay: () => void;
}

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

const toArabicDigits = (value: string) =>
  value.replace(/\d/g, (digit) => ARABIC_DIGITS[Number(digit)]);

const phoneGroups = (value: string) => {
  const digits = value.replace(/\D/g, '');
  return (digits.match(/.{1,3}/g) ?? []).map(toArabicDigits);
};

const whatsappNumber = (value: string) => {
  const digits = value.replace(/\D/g, '');
  return digits.startsWith('0') && digits.length === 11 ? `20${digits.slice(1)}` : digits;
};

const PhoneGroups = ({ value, large = false }: { value: string; large?: boolean }) => {
  const groups = phoneGroups(value);
  if (groups.length === 0) return <span>—</span>;

  return (
    <span
      dir="ltr"
      style={{ unicodeBidi: 'isolate' }}
      className={`inline-flex items-center justify-center font-extrabold tracking-wide text-[#0d1722] ${large ? 'text-[25px] leading-none' : 'text-[16px]'}`}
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
  isCurrent,
  onReplay,
}: GarageRenewalReceiptProps) => {
  const contactPhone = referrer?.phone || adminPhone;
  const dialablePhone = normalizePhone(contactPhone);
  const whatsappPhone = whatsappNumber(contactPhone);

  return (
    <section
      aria-label="تجديد الباقة"
      className="renewal-receipt arrive-in mt-4 rounded-[26px] border-[1.5px] border-[#dde3de] bg-white px-4 pb-4 pt-4 shadow-[0_10px_24px_-12px_rgba(13,23,34,0.12)]"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-extrabold text-[#0d1722]">{isCurrent ? 'باقتك' : 'الباقة'}</span>
        <button
          type="button"
          onClick={onReplay}
          aria-label="حركة السعر"
          title="حركة السعر"
          className="tactile-press touch-manipulation grid h-9 w-9 place-items-center rounded-xl border border-[#d7dfd9] bg-[#f6f9f6] text-xl font-black text-[#0d1722] outline-none"
        >
          <span aria-hidden="true">↻</span>
        </button>
      </div>

      <div className="mt-3 flex items-center gap-3 rounded-[18px] border border-[#d7dfd9] bg-[#f6f9f6] px-3 py-3">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[#0d1722] text-[13px] font-extrabold text-[#74e38c]">
          {'١'}
        </span>
        <div className="min-w-0 flex-1 text-center">
          <p className="text-[11.5px] font-bold text-[#65717e]">{'المحفظة'}</p>
          <div className="mt-1 overflow-x-hidden">
            <PhoneGroups value={walletNumber} large />
          </div>
        </div>
      </div>

      <div className="renewal-arrow-track pointer-events-none relative mx-auto my-2 h-3 w-24 text-[#12783c]" aria-hidden="true">
        <span className="renewal-arrow">
          <ArrowLeft className="h-3 w-6" />
        </span>
        <span className="renewal-arrow renewal-arrow-delayed">
          <ArrowLeft className="h-3 w-6" />
        </span>
      </div>

      <div className="flex items-center gap-3" data-renewal-payment-row>
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[#74e38c] text-[13px] font-extrabold text-[#0d1722]">
          {'٢'}
        </span>
        <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
          <span className="text-sm font-extrabold text-[#0d1722]">{'ادفع'}</span>
          <strong key={option.id} className="arrive-in inline-flex items-baseline gap-1 font-extrabold text-[#12783c]">
            <span data-renewal-price-slot className="inline-block min-w-[32px] rounded-lg px-1.5 py-0.5 tabular-nums">
              {formatNumberAr(option.priceEgp)}
            </span>
            <span className="text-[11px] font-semibold text-[#65717e]">{'ج.م'}</span>
          </strong>
        </div>
      </div>

      {contactPhone ? (
        <div className="mt-4 border-t border-[#e5ebe6] pt-3" data-renewal-contact>
          <div>
            <p className="text-[11.5px] font-bold text-[#65717e]">{referrer ? 'مندوبك' : 'الإدارة'}</p>
            <div className="mt-1 max-w-full overflow-x-hidden">
              <PhoneGroups value={contactPhone} />
            </div>
          </div>
          <div className="mt-3 flex items-center gap-2" data-renewal-contact-actions>
            <a
              href={`tel:${dialablePhone}`}
              className="tactile-press touch-manipulation inline-flex flex-1 items-center justify-center gap-1.5 rounded-[13px] bg-[#0d1722] px-3 py-2.5 text-[12px] font-extrabold text-white"
            >
              <Phone className="h-3.5 w-3.5 text-[#74e38c]" />
              <span>اتصال</span>
            </a>
            <a
              href={`https://wa.me/${whatsappPhone}`}
              target="_blank"
              rel="noreferrer"
              className="tactile-press touch-manipulation inline-flex flex-1 items-center justify-center rounded-[13px] border border-[#74e38c] bg-[#f6f9f6] px-3 py-2.5 text-[12px] font-extrabold text-[#0d1722]"
            >
              <span>واتساب</span>
            </a>
          </div>
        </div>
      ) : (
        <p className="mt-4 border-t border-[#e5ebe6] pt-3 text-xs font-bold text-[#65717e]">{'لا يوجد رقم'}</p>
      )}
    </section>
  );
};
