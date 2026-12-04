import React from 'react';
import { creditsForEgp, RATE_PREVIEW_EGP } from '../../utils/creditRate';
import { formatArabicDigits } from '../../utils/plates';

interface SmartActionPromptProps {
  paymentWalletNumber?: string;
  /**
   * The garage's EFFECTIVE credit price in EGP-per-credit (per-garage
   * override if the admin set one, otherwise the global rate). The caller
   * (GarageDashboardView) resolves the precedence; 1 is the legacy default.
   * Drives the relatable recharge sentence — garages think in cars, not
   * credits — using the same rounding as the Worker's grant math, so the
   * number on the wall is exactly what the server will grant.
   */
  egpPerCredit?: number;
}

/**
 * Format a digit string with dashes every 3 characters so it reads as
 * a hero number without visual confusion.
 *   "01552411323" → "015-524-113-23"
 */
const formatWithDashes = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const groups = trimmed.match(/.{1,3}/g);
  return groups ? groups.join('-') : trimmed;
};

/**
 * Depleted-balance payment wall. Renders above the RegistrationCard when
 * balance = 0 (the persistent balance card is hidden in this state by
 * GarageDashboardView, and the wall itself hides while the keypad is open).
 * It warns but never blocks checkout — cars already inside stay
 * check-outable; only new check-ins are rejected server-side.
 *
 * Minimal layout: warning icon → headline → one short prompt → hero wallet
 * number (dashed). No copy button, no explanatory paragraph, no hints.
 */
export const SmartActionPrompt: React.FC<SmartActionPromptProps> = ({ paymentWalletNumber, egpPerCredit }) => {
  const walletNumber = (paymentWalletNumber || '').trim();
  const dashed = formatWithDashes(walletNumber);
  // Owner request (2026-12-04): the prompt speaks the garage's language —
  // "send 100 EGP, get N cars" — with the car count computed at the
  // garage's effective price and the same whole-credit rounding the grant
  // route applies, so the wall never promises a number the Worker won't
  // deliver.
  const carCount = creditsForEgp(egpPerCredit ?? 1, RATE_PREVIEW_EGP);

  return (
    <div
      id="smart-action-prompt-card"
      className="bg-[#faf9f6] dark:bg-slate-900 rounded-[2rem] border-2 border-amber-500/60 relative shrink-0 p-6 sm:p-8 max-w-md md:max-w-xl mx-auto w-full "
      dir="rtl"
    >
      {/* Headline */}
      <h3 className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white mb-3 text-center">
        رصيدك خلص
      </h3>

      {dashed ? (
        <>
          {/* One short prompt — relatable, priced in the garage's own cars */}
          <p className="text-sm font-bold text-slate-500 dark:text-slate-400 mb-4 text-center">
            {`أبعت مبلغ ${formatArabicDigits(RATE_PREVIEW_EGP)}ج علشان تشحن ${formatArabicDigits(carCount)} سيارة`}
          </p>

          {/* Hero wallet number, dashed for readability. Owner directive
              (2026-12-04): no icon — and the "محفظة فقط" caption under the
              number is critical, so the money is sent as a WALLET transfer
              and never to the same digits as a regular call/collect. */}
          <div className="flex flex-col items-center gap-1">
            <span
              dir="ltr"
              className="font-mono text-3xl sm:text-4xl font-black text-slate-900 dark:text-white tracking-wide"
            >
              {dashed}
            </span>
            <span className="text-xs font-black text-amber-700 dark:text-amber-400">
              محفظة فقط
            </span>
          </div>
        </>
      ) : (
        <p className="text-sm font-bold text-slate-500 dark:text-slate-400 text-center">
          تواصل مع الإدارة لشحن رصيد جديد.
        </p>
      )}
    </div>
  );
};
