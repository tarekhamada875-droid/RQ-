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
 * Torn-receipt design (owner decision 2026-12-04): thermal paper with
 * serrated edges, a red rubber-stamp headline, and a round "wallet only"
 * ink seal that re-presses every few seconds as the attention cue.
 * The visual identity lives in src/index.css (.receipt-*). No copy button,
 * no explanatory paragraph, no icons.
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
      className="receipt-wall-wrap"
      dir="rtl"
    >
      <div className="receipt-wall">
        {dashed ? (
          <>
            <span className="receipt-seal">محفظة فقط</span>
            <h3 className="receipt-headline">رصيدك خلص</h3>
            <p className="receipt-sentence">
              {`أبعت مبلغ ${formatArabicDigits(RATE_PREVIEW_EGP)}ج علشان تشحن ${formatArabicDigits(carCount)} سيارة`}
            </p>
            <span className="receipt-number" dir="ltr">
              {dashed}
            </span>
          </>
        ) : (
          <>
            <h3 className="receipt-headline">رصيدك خلص</h3>
            <p className="receipt-sentence">تواصل مع الإدارة لشحن رصيد جديد.</p>
          </>
        )}
      </div>
    </div>
  );
};
