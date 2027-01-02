/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Phone } from 'lucide-react';
import type { GaragePackageOption, GarageReferrer } from '../../services/garageService';
import { formatNumberAr } from '../../utils/money';
import { normalizePhone } from '../../utils/plates';

interface GarageRenewalReceiptProps {
  option: GaragePackageOption;
  displayedPrice?: number;
  walletNumber: string;
  adminPhone: string;
  referrer: GarageReferrer | null;
}

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

const toArabicDigits = (value: string) =>
  value.replace(/\d/g, (digit) => ARABIC_DIGITS[Number(digit)]);

const phoneGroups = (value: string) => {
  const digits = value.replace(/\D/g, '');
  return (digits.match(/.{1,3}/g) ?? []).map(toArabicDigits);
};

const PhoneGroups = ({ value }: { value: string }) => {
  const groups = phoneGroups(value);
  if (groups.length === 0) return <span>—</span>;

  return (
    <span dir="ltr" className="renewal-phone-groups">
      {groups.map((group, index) => (
        <span key={index} className="renewal-phone-group">
          {index > 0 && <span aria-hidden="true" className="renewal-phone-separator">-</span>}
          <span>{group}</span>
        </span>
      ))}
    </span>
  );
};

/**
 * Current renewal receipt: shows the selected package price and wallet, then
 * offers a call to the referring delegate or admin support phone. It does not
 * create a payment request; package state changes only through the server's
 * admin approval path.
 */
export const GarageRenewalReceipt = ({
  option,
  displayedPrice,
  walletNumber,
  adminPhone,
  referrer,
}: GarageRenewalReceiptProps) => {
  const contactPhone = referrer?.phone || adminPhone;
  const dialablePhone = normalizePhone(contactPhone);

  return (
    <section aria-label="تجديد الباقة" className="renewal-steps" data-renewal-receipt>
      <div className="renewal-step renewal-step-one">
        <div className="renewal-step-head">
          <span className="renewal-step-badge renewal-step-badge-dark">الخطوة ١</span>
          <div className="renewal-price-row" data-renewal-payment-row>
            <span className="renewal-price-verb">حوّل</span>
            <strong data-renewal-price-slot className="renewal-price-value">
              {formatNumberAr(displayedPrice ?? option.priceEgp)}
            </strong>
            <span className="renewal-price-currency">جنيه</span>
          </div>
        </div>
        <div className="renewal-wallet" data-renewal-wallet dir="ltr">
          <PhoneGroups value={walletNumber} />
        </div>
      </div>

      <div className="renewal-down-arrow" aria-hidden="true">↓</div>

      <div className="renewal-step renewal-step-two" data-renewal-contact>
        <div className="renewal-step-head">
          <span className="renewal-step-badge renewal-step-badge-green">الخطوة ٢</span>
        </div>
        <p className="renewal-contact-message">
          {'اتصل بينا علشان نعرف رقم المحفظة اللى حولت منه مبلغ الباقة'}
        </p>
        {contactPhone ? (
          <div className="renewal-actions" data-renewal-contact-actions>
            <a
              href={`tel:${dialablePhone}`}
              className="renewal-call-action tactile-press touch-manipulation"
              title={contactPhone}
            >
              <Phone className="renewal-call-icon" aria-hidden="true" />
              <span>اتصال</span>
            </a>
          </div>
        ) : (
          <p className="renewal-no-contact">{'لا يوجد رقم'}</p>
        )}
      </div>
    </section>
  );
};
