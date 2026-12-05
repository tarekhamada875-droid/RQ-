import { memo, useRef, useState, useEffect } from 'react';
import { LogOut, Trash2 } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { safeDate, formatEntryTimeParts, AR_DAY } from '../../utils/dates';
import { calculateCost } from '../../utils/cost';
import { formatArabicDigits } from '../../utils/plates';
import { isWithinEntryErrorWindow } from '../../utils/graceWindow';
import { useServerTimeNow } from '../../hooks/serverTimeContext';
import type { Vehicle, Garage } from '../../types';

interface CheckoutReceiptProps {
  vehicle: Vehicle;
  garage: Garage;
  /** Parent wires this to the vehicle-ops context (sets selectedVehicle,
   *  then confirmCheckOut) — same authority chain as the old modal. */
  onConfirm: (vehicle: Vehicle) => void;
  onDelete: (vehicle: Vehicle) => void;
  isLoading: boolean;
  loadingType: string | null;
}

const ARMED_LABEL = '\u0627\u0636\u063a\u0637 \u062a\u0627\u0646\u064a \u0644\u0644\u062a\u0623\u0643\u064a\u062f';
const BASE_LABEL = '\u062e\u0631\u0648\u062c';
const DELETE_WINDOW_NOTICE =
  '\u0627\u0644\u062d\u0630\u0641 \u062e\u0644\u0627\u0644 \u0665 \u062f\u0642\u0627\u064a\u0642 \u0645\u0646 \u0627\u0644\u062f\u062e\u0648\u0644 \u0641\u0642\u0637 \u2014 \u0648\u0628\u0644\u0627 \u0631\u0635\u064a\u062f \u0631\u0627\u062c\u0639';
const CHECKOUT_LATER_NOTICE =
  '\u0627\u0644\u062e\u0631\u0648\u062c \u0645\u062a\u0627\u062d \u0628\u0639\u062f \u0665 \u062f\u0642\u0627\u064a\u0642 \u2014 \u0644\u0648 \u062f\u062e\u0648\u0644 \u063a\u0644\u0637 \u0627\u0645\u0633\u062d \u0627\u0644\u0639\u0631\u0628\u064a\u0629';

/**
 * CheckoutReceipt — the in-place checkout ticket.
 *
 * Owner design pick 13 (2026-12-05, "الشرائط الزاحفة"): giant sun-readable
 * price with the currency to its left, the duration as a highlighted green
 * pill, and a 75/25 action row — checkout (with brand-orange candy stripes
 * crawling inside it) + delete. Confirming slams a green seal across the
 * whole receipt ("✓ تم الخروج").
 *
 * Rule parity with CheckOutModal (keep both in sync):
 *  - 5-minute entry-error window, entrant-only: inside the window the
 *    DELETE button is the live action and checkout taps explain themselves;
 *    after the window checkout is live and delete taps explain themselves.
 *    The Worker enforces the same. Deletion never returns credit.
 *  - cost preview mirrors the Worker via calculateCost.
 *  - two-step confirm (tap → armed → tap again, 10s auto-revert) so a
 *    checkout can never happen by accident.
 */
export const CheckoutReceipt = memo(function CheckoutReceipt({
  vehicle,
  garage,
  onConfirm,
  onDelete,
  isLoading,
  loadingType,
}: CheckoutReceiptProps) {
  const now = useServerTimeNow();
  const entryDate = vehicle.entryTime ? safeDate(vehicle.entryTime) : now;
  const diffMs = Math.max(0, now.getTime() - entryDate.getTime());
  const isInitialMinute = !vehicle.isSubscriber && isWithinEntryErrorWindow(diffMs);
  const canDelete = vehicle.enteredByEntityId === garage.id && vehicle.enteredByRole === 'garage';
  const deleteActive = isInitialMinute && canDelete;

  const [armed, setArmed] = useState(false);
  const [stamped, setStamped] = useState(false);
  const [shake, setShake] = useState<'checkout' | 'delete' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const noticeTimerRef = useRef<NodeJS.Timeout | null>(null);
  const shakeTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current);
  }, []);

  const flashNotice = (message: string, target: 'checkout' | 'delete') => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current);
    setNotice(message);
    setShake(target);
    noticeTimerRef.current = setTimeout(() => setNotice(null), 2600);
    shakeTimerRef.current = setTimeout(() => setShake(null), 350);
  };

  const handleCheckout = () => {
    if (isLoading || stamped) return;
    if (isInitialMinute && canDelete) {
      // Inside the entry-error window the ONLY action is delete (no 0-EGP
      // checkout) — same rule the old modal enforced.
      flashNotice(CHECKOUT_LATER_NOTICE, 'checkout');
      return;
    }
    if (!armed) {
      if (timerRef.current) clearTimeout(timerRef.current);
      setArmed(true);
      timerRef.current = setTimeout(() => setArmed(false), 10000);
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    setStamped(true);
    onConfirm(vehicle);
  };

  const handleDelete = () => {
    if (isLoading || stamped) return;
    if (deleteActive) {
      onDelete(vehicle);
      return;
    }
    flashNotice(DELETE_WINDOW_NOTICE, 'delete');
  };

  const cost = calculateCost(vehicle, garage, now);
  const totalMinutes = Math.floor(diffMs / 60000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;
  const duration = days > 0
    ? `${formatArabicDigits(days)} ${AR_DAY(days)}${hours > 0 ? ` ${formatArabicDigits(hours)} \u0633` : ''}${minutes > 0 ? ` ${formatArabicDigits(minutes)} \u062f` : ''}`
    : hours > 0
      ? `${formatArabicDigits(hours)} \u0633${minutes > 0 ? ` ${formatArabicDigits(minutes)} \u062f` : ''}`
      : `${formatArabicDigits(minutes)} \u062f`;
  const parts = formatEntryTimeParts(vehicle.entryTime || now, now);

  return (
    <div
      className={`self-contained mt-2 checkout-receipt-in w-full rounded-2xl border-2 border-slate-900 dark:border-black bg-[#faf9f6] dark:bg-slate-900 px-4 pt-5 pb-4 flex flex-col gap-4 select-none relative overflow-hidden${stamped ? ' receipt-stamped' : ''}`}
    >
      {/* THE price — huge, centered, currency to its left, sun-readable. */}
      {vehicle.isSubscriber ? (
        <div className="flex flex-col items-center leading-none">
          <span className="text-4xl font-black text-emerald-600 dark:text-emerald-400">
            {'\u0645\u0634\u062a\u0631\u0643 \u0634\u0647\u0631\u064a'}
          </span>
          <span className="text-xs font-bold text-slate-400 dark:text-slate-500 mt-2">
            {'\u0645\u0641\u064a\u0634 \u0631\u0633\u0648\u0645 \u062e\u0631\u0648\u062c'}
          </span>
        </div>
      ) : (
        <div className="flex items-baseline justify-center gap-2.5 leading-none">
          <p className="text-[clamp(104px,32vw,140px)] font-black text-slate-900 dark:text-white font-mono tabular-nums leading-none text-center tracking-[-2px]">
            {formatArabicDigits(cost)}
          </p>
          <span className="text-[28px] font-black text-slate-500 dark:text-slate-400">
            {'\u062c.\u0645'}
          </span>
        </div>
      )}

      {/* Duration (highlighted pill) + arrival — the only facts besides the price. */}
      <div className="flex items-center justify-between gap-3">
        <span className="inline-flex items-center gap-1.5 bg-emerald-600 text-white rounded-full px-4 py-2 text-[17px] font-black tabular-nums shadow-sm">
          <span className="text-[11px] font-bold opacity-85">{'\u0628\u0627\u0644\u062c\u0631\u0627\u062c \u0645\u0646\u0630'}</span>
          {duration}
        </span>
        <span className="text-xs font-black text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
          <span>{parts.main}</span>
          <span className="text-emerald-600 dark:text-emerald-400">
            {parts.isToday ? '\u0627\u0644\u064a\u0648\u0645' : parts.sub}
          </span>
        </span>
      </div>

      {/* Action row — checkout 75% (crawling brand stripes) + delete 25%. */}
      <div className="flex gap-2.5">
        <button
          onClick={handleCheckout}
          disabled={isLoading}
          aria-label={armed ? `\u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629 ${vehicle.plateNumber}` : '\u0628\u062f\u0621 \u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629'}
          className={`tactile-press touch-manipulation relative overflow-hidden flex-[3_1_0%] h-16 rounded-2xl text-white font-black text-lg flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${armed ? 'bg-red-600' : 'bg-red-500'}${shake === 'checkout' ? ' receipt-shake' : ''}`}
        >
          <span className="receipt-stripes" aria-hidden="true" />
          <span className="relative z-[1] flex items-center justify-center gap-2">
            {isLoading && loadingType === 'checkout' ? (
              <Spinner className="!text-white" />
            ) : (
              <LogOut className="w-6 h-6 stroke-[3] text-white" />
            )}
            <span>{isLoading && loadingType === 'checkout' ? '' : armed ? ARMED_LABEL : BASE_LABEL}</span>
          </span>
        </button>
        <button
          onClick={handleDelete}
          disabled={isLoading}
          aria-label={'\u062d\u0630\u0641 \u0627\u0644\u0639\u0631\u0628\u064a\u0629 (\u062f\u062e\u0648\u0644 \u063a\u0644\u0637)'}
          className={`tactile-press touch-manipulation flex-1 h-16 rounded-2xl font-black flex flex-col items-center justify-center gap-0.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${deleteActive ? 'bg-red-600 text-white border-2 border-transparent' : 'bg-white dark:bg-slate-800 text-red-600 dark:text-red-400 border-2 border-red-300 dark:border-red-900'}${shake === 'delete' ? ' receipt-shake' : ''}`}
        >
          {isLoading && loadingType === 'delete' ? (
            <Spinner className="!text-white" />
          ) : (
            <Trash2 className="w-5 h-5" />
          )}
          <span className="text-[10px]">{'\u062d\u0630\u0641'}</span>
        </button>
      </div>

      {notice && (
        <div className="receipt-note-in text-[11px] font-bold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-dashed border-red-300 dark:border-red-900 rounded-lg px-2.5 py-1.5 text-center">
          {notice}
        </div>
      )}

      {/* Slam seal — the payoff across the WHOLE receipt. */}
      <div className="receipt-seal-overlay" role="status">
        <div className="receipt-seal text-center">
          <span className="block text-2xl font-black">
            {'\u2713 \u062a\u0645 \u0627\u0644\u062e\u0631\u0648\u062c'}
          </span>
          <span className="block text-xs font-bold text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
            {vehicle.isSubscriber
              ? '\u0645\u0634\u062a\u0631\u0643 \u0634\u0647\u0631\u064a'
              : `${formatArabicDigits(cost)} \u062c.\u0645 \u00b7 ${duration}`}
          </span>
        </div>
      </div>
    </div>
  );
});

CheckoutReceipt.displayName = 'CheckoutReceipt';
