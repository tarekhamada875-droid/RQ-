/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { Check, Send } from 'lucide-react';
import type { GaragePackageOption } from '../../services/garageService';
import { garageService } from '../../services/garageService';
import { formatNumberAr } from '../../utils/money';
import { normalizeDigits } from '../../../shared/domain/textNormalization';

interface GaragePaymentRequestFormProps {
  /** The package the owner selected in the tray. */
  option: GaragePackageOption;
  /** The displayed price (animated flight target keeps its own value). */
  displayedPrice: number;
  /** The payment wallet number from system config. */
  walletNumber: string;
}

/**
 * Direct renewal payment request (owner decision 2027-01): the garage owner
 * transfers the package price to the admin's wallet, types the phone number
 * they transferred FROM, and sends the request to the admin panel. The
 * request alone does not prove payment — the admin verifies the actual
 * transfer and approves or rejects. No call action, no delegate contact,
 * no multi-step receipt: one card, one form.
 */
export const GaragePaymentRequestForm = ({
  option,
  displayedPrice,
  walletNumber,
}: GaragePaymentRequestFormProps) => {
  const [senderPhone, setSenderPhone] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [sentRequestId, setSentRequestId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  // One idempotency key per form mount, generated lazily on the first
  // submit: every retry of the same submission reuses the SAME key so the
  // server can never create two requests for one owner intent — even when
  // the first response is lost after the server already committed. (The
  // packages page keys this form by package id, so a new package selection
  // starts a fresh form with a fresh key scope.)
  const idempotencyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    // StrictMode (dev) replays effects as setup → cleanup → setup: reset
    // the flag on every setup so the replay never wedges the form.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updatePhone = (value: string) => {
    setSenderPhone(value);
    setError(null);
  };

  const submit = async () => {
    if (submitting || sentRequestId) return;
    // Same normalization the server runs (shared textNormalization): Arabic
    // and Persian digits become plain digits before the pattern check.
    const digits = normalizeDigits(senderPhone).replace(/\D/g, '');
    if (!/^01[0125]\d{8}$/.test(digits)) {
      setError('اكتب رقم الموبايل اللي حولت منه (11 رقم — يبدأ بـ 010 أو 011 أو 012 أو 015).');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      if (!idempotencyKeyRef.current) {
        idempotencyKeyRef.current = `garage_pkg_req_${option.id}_${Date.now()}`;
      }
      const result = await garageService.createGaragePaymentRequest(
        option.id,
        digits,
        idempotencyKeyRef.current,
      );
      if (!mountedRef.current) return;
      setSentRequestId(result.id || 'sent');
    } catch (submitError: unknown) {
      if (!mountedRef.current) return;
      const code = (submitError as { message?: string } | null | undefined)?.message || '';
      if (code.includes('REQUEST_ALREADY_PENDING')) {
        setError('في طلب تفعيل لسه تحت المراجعة للجراج ده. استنى رد الإدارة.');
      } else if (code.includes('INVALID_SENDER_PHONE')) {
        setError('رقم الموبايل غير صحيح. تأكد إنه 11 رقم ويبدأ بـ 010 أو 011 أو 012 أو 015.');
      } else {
        setError('مش قادرين نرسل الطلب دلوقتي. اتأكد من الإنترنت وحاول تاني.');
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  if (sentRequestId) {
    return (
      <section
        aria-label="تم إرسال طلب التفعيل"
        className="renewal-request renewal-request-sent"
        data-renewal-request
        data-request-sent
      >
        <div className="renewal-sent-card">
          <span className="renewal-sent-icon" aria-hidden="true">
            <Check className="h-5 w-5" strokeWidth={3} />
          </span>
          <p className="renewal-sent-title">{'تم إرسال طلب التفعيل للإدارة'}</p>
          <p className="renewal-sent-message">
            {'الإدارة هتراجع التحويل، وبعد التأكيد هتلاقي الباقة مفعّلة في الجراج.'}
          </p>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="طلب تفعيل الباقة" className="renewal-request" data-renewal-request>
      <div className="renewal-step">
        <div className="renewal-step-head">
          <div className="renewal-price-row" data-renewal-payment-row>
            <span className="renewal-price-verb">حوّل</span>
            <strong data-renewal-price-slot className="renewal-price-value">
              {formatNumberAr(displayedPrice)}
            </strong>
            <span className="renewal-price-currency">جنيه</span>
          </div>
        </div>
        <div className="renewal-wallet" data-renewal-wallet dir="ltr">
          {walletNumber || '—'}
        </div>
        <p className="renewal-instructions">
          {'حوّل مبلغ الباقة على المحفظة، اكتب رقم الموبايل اللي حولت منه، وابعت الطلب للإدارة.'}
        </p>

        <label className="renewal-phone-field">
          <span className="renewal-phone-label">{'رقم الموبايل اللي حولت منه'}</span>
          <input
            type="tel"
            inputMode="numeric"
            dir="ltr"
            value={senderPhone}
            onChange={(event) => updatePhone(event.target.value)}
            placeholder="01xxxxxxxxx"
            maxLength={11}
            disabled={submitting}
            className="renewal-phone-input"
            aria-label="رقم الموبايل اللي حولت منه"
            autoComplete="off"
            data-sender-phone-input
          />
        </label>

        {error && (
          <p role="alert" className="renewal-error" data-request-error>
            {error}
          </p>
        )}

        <button
          type="button"
          onClick={() => void submit()}
          disabled={submitting}
          className="renewal-send-action tactile-press touch-manipulation"
          data-send-request
        >
          <Send className="renewal-send-icon" aria-hidden="true" />
          <span>{submitting ? 'جاري الإرسال...' : 'إرسال الطلب للإدارة'}</span>
        </button>
        <p className="renewal-hint">
          {'الطلب بيوصل للإدارة للمراجعة — التفعيل بيحصل بعد التأكد من التحويل.'}
        </p>
      </div>
    </section>
  );
};
