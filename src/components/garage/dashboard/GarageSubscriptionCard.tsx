import { memo, useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Garage } from '../../../types';
import { formatArabicDigits } from '../../../utils/plates';
import { formatNumberEn } from '../../../utils/money';
import { CRITICAL_CREDIT_THRESHOLD, LOW_CREDIT_WARNING_THRESHOLD } from '../../../utils/limits';

interface GarageSubscriptionCardProps {
  garage: Garage;
  /**
   * Local-first: when a chip-box is active the server wallet is 0 by design,
   * so the dashboard passes the box-aware spendable total here. When absent,
   * the card reads the server wallet as before.
   */
  creditsOverride?: number;
}

// The five falling tracks, center-out: center (0s) → inner pair (0.12s) →
// outer pair (0.24s). The digital-rain costume rides these frozen tracks.
const DEBIT_RAIN_POSITIONS = ["center", "inner-left", "inner-right", "outer-left", "outer-right"] as const;

export const GarageSubscriptionCard = memo(({ garage, creditsOverride }: GarageSubscriptionCardProps) => {
  const totalCredits = Math.max(0, Number(creditsOverride ?? garage.credits ?? 0));
  const isLowCredit = totalCredits <= LOW_CREDIT_WARNING_THRESHOLD;
  const isCriticalCredit = totalCredits <= CRITICAL_CREDIT_THRESHOLD;
  const previousCredits = useRef<number | null>(null);
  const [showDebitFeedback, setShowDebitFeedback] = useState(false);
  // Incremented on every debit so React remounts the arrows and the CSS
  // animation re-triggers for each confirmed balance decrease.
  const [debitNonce, setDebitNonce] = useState(0);

  // The last streak finishes after a 1.35s fall plus a 0.36s outer companion
  // delay. Keep the visual feedback mounted briefly afterward rather than
  // cutting it off.
  const DEBIT_FEEDBACK_MS = 1800;

  useEffect(() => {
    if (previousCredits.current !== null && totalCredits < previousCredits.current) {
      setShowDebitFeedback(true);
      setDebitNonce((n) => n + 1);
      const timer = window.setTimeout(() => setShowDebitFeedback(false), DEBIT_FEEDBACK_MS);
      previousCredits.current = totalCredits;
      return () => window.clearTimeout(timer);
    }
    previousCredits.current = totalCredits;
  }, [totalCredits]);

  if (garage.billingModel !== 'prepaid_credits' && typeof garage.credits !== 'number') return null;

  return (
    <div className="flex gap-4 shrink-0 w-full select-none" id="persistent_balance_card">
      <div className={`flex-1 rounded-[1.75rem] border flex flex-col items-center justify-center text-center relative overflow-hidden bg-[#faf9f6] dark:bg-slate-900 elev-panel ${isLowCredit ? 'credit-warning-active' : ''} ${showDebitFeedback ? 'border-rose-400' : isCriticalCredit ? 'border-rose-500 dark:border-rose-400' : isLowCredit ? 'border-yellow-400 dark:border-yellow-500' : 'border-slate-200 dark:border-slate-800'}`}>
        {isLowCredit && (
          <div
            role="status"
            data-testid="low-credit-indicator"
            className={`credit-warning-board ${isCriticalCredit ? 'credit-warning-critical' : ''}`}
          >
            <div className="credit-warning-odo" aria-hidden="true">
              <div className="credit-warning-track">
                <div className="credit-warning-item">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  <span>{isCriticalCredit ? 'آخر رصيد' : 'رصيدك بيخلص'}</span>
                </div>
                <div className="credit-warning-item">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  <span>{isCriticalCredit ? 'آخر رصيد' : 'رصيدك بيخلص'}</span>
                </div>
                <div className="credit-warning-item">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  <span>{isCriticalCredit ? 'آخر رصيد' : 'رصيدك بيخلص'}</span>
                </div>
              </div>
            </div>
            <span className="sr-only">
              {isCriticalCredit ? 'آخر رصيد' : 'رصيدك بيخلص'}
            </span>
          </div>
        )}
        <span className="relative z-10 text-xs md:text-sm font-bold text-slate-500 dark:text-slate-400">
          {'الرصيد'}
        </span>
        <div className={`relative z-10 py-1 text-4xl md:text-7xl font-black font-mono tabular-nums ${showDebitFeedback ? 'text-rose-600 dark:text-rose-400' : 'text-slate-900 dark:text-slate-100'}`} aria-live="polite">
          {formatArabicDigits(formatNumberEn(totalCredits))}
        </div>
        {showDebitFeedback && (
          <span key={debitNonce} id="balance_arrows_container" aria-hidden="true" className="absolute inset-0 z-20 overflow-hidden pointer-events-none" data-testid="credit-debit-feedback">
            {/* Digital rain (owner pick, 2026-11-17): main light streak per
                track — center first, then the inner pair, then the outer pair. */}
            {DEBIT_RAIN_POSITIONS.map((position) => (
              <span
                key={position}
                className={`credit-debit-arrow credit-debit-arrow-${position}`}
                data-testid="credit-debit-arrow"
              >
                <span className="credit-debit-rain" />
              </span>
            ))}
            {/* Fainter thin companions, a beat behind each track's main streak. */}
            {DEBIT_RAIN_POSITIONS.map((position) => (
              <span
                key={`${position}-thin`}
                className={`credit-debit-arrow credit-debit-arrow-${position} credit-debit-arrow-thin`}
                data-testid="credit-debit-arrow-thin"
              >
                <span className="credit-debit-rain credit-debit-rain-thin" />
              </span>
            ))}
          </span>
        )}
        <span className="sr-only">إجمالي الرصيد {formatArabicDigits(totalCredits)}</span>
      </div>
    </div>
  );
});
