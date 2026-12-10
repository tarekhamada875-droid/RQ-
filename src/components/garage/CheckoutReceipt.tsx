import { memo, useRef, useState, useEffect } from 'react';
import { LogOut, Trash2 } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { safeDate, formatEntryTimeParts, AR_DAY } from '../../utils/dates';
import { calculateCost } from '../../utils/cost';
import { VEHICLE_COST_GRACE_WINDOW_MS } from '../../utils/limits';
import { formatArabicDigits } from '../../utils/plates';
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
  /** Tap-guard (owner report 2026-12-05): the receipt appears exactly
   *  where the typing finger just was, so a reflex tap lands on خروج.
   *  For this long after the receipt mounts the action row swallows all
   *  taps (visually muted while doing so). 0 disables it (tests). */
  coolDownMs?: number;
}

const DEFAULT_TAP_COOL_DOWN_MS = 700;

const ARMED_LABEL = '\u0627\u0636\u063a\u0637 \u062a\u0627\u0646\u064a \u0644\u0644\u062a\u0623\u0643\u064a\u062f';
const BASE_LABEL = '\u062e\u0631\u0648\u062c';
const DELETE_ARMED_LABEL = '\u062a\u0623\u0643\u064a\u062f \u0627\u0644\u062d\u0630\u0641';

/**
 * CheckoutReceipt — the in-place checkout ticket.
 *
 * Owner design pick 13 (2026-12-05, "الشرائط الزاحفة"): giant sun-readable
 * price with the currency to its left and the duration as a highlighted
 * green pill.
 * Owner layout pick "الرف المنفصل" (2026-12-05): the actions leave the receipt
 * paper entirely — they stand as a slim detached rail on the LEFT side
 * (RTL), delete on TOP and checkout UNDERNEATH, so the dangerous action is
 * farthest from the typing finger and the paper stays clean. Checkout
 * Owner meta pick ٤ (2026-12-05): the arrival time becomes a tiny
 * cash-receipt header line above the price and the duration pill stands
 * alone, centered, under the price — no more two-element row fighting
 * over the narrowed paper.
 * Checkout keeps the brand-orange candy stripes crawling inside it. Confirming
 * slams a green seal across the whole receipt ("✓ تم الخروج").
 *
 * Business rules (delete-anytime / cost-grace), enforced identically server-side:
 *  - deletion is allowed at ANY age after check-in (owner rule 2026-12-05,
 *    the old 5-minute window is gone) and erases the visit as if the car
 *    never existed; entrant-only; the Worker enforces the same and
 *    deletion never returns credit.
 *  - while the visit is inside the FREE cost-grace window the price is
 *    definitionally 0 (owner report 2026-12-05): the checkout button does
 *    not appear at all — the delete button stands alone and IS the way
 *    out, erasing the mistaken entry as if it never existed. Checkout
 *    reappears live the moment the grace window passes and the price
 *    goes positive. Subscribers always keep checkout (their price panel
 *    reads مشترك شهري, never a bare 0).
 *  - cost preview mirrors the Worker via calculateCost.
 *  - both actions are two-step (tap → armed → tap again, 10s auto-revert)
 *    so neither checkout nor an irreversible delete can happen by accident.
 */
export const CheckoutReceipt = memo(function CheckoutReceipt({
  vehicle,
  garage,
  onConfirm,
  onDelete,
  isLoading,
  loadingType,
  coolDownMs = DEFAULT_TAP_COOL_DOWN_MS,
}: CheckoutReceiptProps) {
  const now = useServerTimeNow();
  const entryDate = vehicle.entryTime ? safeDate(vehicle.entryTime) : now;
  const diffMs = Math.max(0, now.getTime() - entryDate.getTime());
  const canDelete = vehicle.enteredByEntityId === garage.id && vehicle.enteredByRole === 'garage';

  const [armed, setArmed] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [stamped, setStamped] = useState(false);
  const [cooling, setCooling] = useState(coolDownMs > 0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const deleteTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (coolDownMs <= 0) return;
    const t = setTimeout(() => setCooling(false), coolDownMs);
    return () => clearTimeout(t);
  }, [coolDownMs]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
  }, []);

  const handleCheckout = () => {
    if (cooling || isLoading || stamped) return;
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

  // Deletion is irreversible and now legal at any age — it gets the same
  // two-step arm as checkout so a mistap can never erase a visit.
  const handleDelete = () => {
    if (cooling || isLoading || stamped || !canDelete) return;
    if (!deleteArmed) {
      if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
      setDeleteArmed(true);
      deleteTimerRef.current = setTimeout(() => setDeleteArmed(false), 10000);
      return;
    }
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
    onDelete(vehicle);
  };

  const computedCost = calculateCost(vehicle, garage, now);
  // Owner report 2026-12-05: a 0 price must never offer a checkout — inside
  // the grace window the only correct exit is the delete-as-if-never-existed
  // gesture. Subscribers are excluded (their price panel is not a 0 price).
  const isFreeGraceExit = !vehicle.isSubscriber && diffMs < VEHICLE_COST_GRACE_WINDOW_MS;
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
      className={`self-contained mt-2 checkout-receipt-in w-full flex flex-row items-stretch gap-2.5 select-none relative overflow-hidden${stamped ? ' receipt-stamped' : ''}`}
    >
      {/* THE paper — price + facts only, nothing else touches it. */}
      <div className="flex-1 min-w-0 rounded-2xl border-2 border-slate-900 dark:border-black bg-[#faf9f6] dark:bg-slate-900 px-4 pt-5 pb-4 flex flex-col gap-4 justify-center relative overflow-hidden">
        {/* Receipt header — owner meta pick ٤ (2026-12-05): the arrival time as
            a tiny cash-receipt header line above the price. */}
        <div className="flex justify-center items-center text-[10.5px] text-slate-400 dark:text-slate-500 font-black tracking-wide border-b border-dashed border-slate-200 dark:border-slate-700 pb-1.5 tabular-nums">
          <span>{'دخول'}</span>
          <span className="px-1.5 opacity-60">{'·'}</span>
          <span>{parts.isToday ? 'اليوم' : parts.sub}</span>
          <span className="px-1.5 opacity-60">{'·'}</span>
          <span>{parts.main}</span>
        </div>

        {/* THE price — huge, centered, currency to its left, sun-readable. */}
        {vehicle.isSubscriber ? (
          <div className="flex flex-col items-center leading-none">
            <span className="text-4xl font-black text-amber-600 dark:text-amber-400">
              {'مشترك شهري'}
            </span>
            <span className="text-xs font-bold text-slate-400 dark:text-slate-500 mt-2">
              {'مفيش رسوم خروج'}
            </span>
          </div>
        ) : (
          <div className="flex flex-col items-center leading-none">
            <div className="flex items-baseline justify-center gap-2.5">
              <p className="text-[clamp(104px,32vw,140px)] font-black text-slate-900 dark:text-white font-mono tabular-nums leading-none text-center tracking-[-2px]">
                {formatArabicDigits(computedCost)}
              </p>
            <span className="text-[28px] font-black text-slate-500 dark:text-slate-400">
              {'ج.م'}
            </span>
            </div>
          </div>
        )}

        {/* Duration pill stands alone, centered — owner meta pick ٤ (2026-12-05). */}
        <div className="flex justify-center">
          <span className="inline-flex items-center bg-amber-600 text-white rounded-full px-4 py-2 text-[17px] font-black tabular-nums shadow-sm">
            {duration}
          </span>
        </div>

      </div>

      {/* The detached rail — owner layout pick "الرف المنفصل" (2026-12-05):
          both actions stand vertically to the LEFT of the paper (RTL): delete
          on TOP, checkout UNDERNEATH. Owner pick 2 "النموّ" states:
          checkout is brand orange, delete is dark ink; arming a button GROWS
          it with a pop + pulsing halo (orange ring for checkout, red for
          delete) while the sibling dims and shrinks — every state is
          unmistakable. While the tap-guard is active the rail is muted and
          swallows taps. */}
      <div
        className={`w-20 shrink-0 rounded-2xl border-2 border-slate-900 dark:border-black bg-white dark:bg-slate-800 p-2 shadow-md flex flex-col gap-2.5${cooling ? ' pointer-events-none opacity-60' : ''}`}
        aria-disabled={cooling}
      >
        <button
          onClick={handleDelete}
          disabled={isLoading || !canDelete}
          aria-label={'حذف العربية (دخول غلط)'}
          className={`receipt-armable tactile-press touch-manipulation ${isFreeGraceExit ? 'flex-1 min-h-[64px]' : 'flex-[0.8_1_0%] min-h-[52px]'} rounded-xl font-black flex flex-col items-center justify-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${deleteArmed ? 'receipt-pop receipt-halo-r bg-red-700 text-white' : `bg-slate-900 dark:bg-slate-700 text-white${armed ? ' receipt-dim' : ''}`}`}
        >
          {isLoading && loadingType === 'delete' ? (
            <Spinner className="!text-white" />
          ) : (
            <Trash2 className="w-5 h-5" />
          )}
          <span className="text-[10px] leading-tight text-center">{deleteArmed ? DELETE_ARMED_LABEL : 'حذف'}</span>
        </button>
        {!isFreeGraceExit && (
        <button
          onClick={handleCheckout}
          disabled={isLoading}
          aria-label={armed ? `تأكيد خروج السيارة ${vehicle.plateNumber}` : 'بدء تأكيد خروج السيارة'}
          className={`receipt-armable tactile-press touch-manipulation relative overflow-hidden flex-1 min-h-[64px] rounded-xl text-white font-black flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${armed ? 'receipt-pop receipt-halo-o bg-gradient-to-b from-slate-700 to-slate-900' : `bg-amber-500${deleteArmed ? ' receipt-dim' : ''}`}`}
        >
          <span className="receipt-stripes" aria-hidden="true" />
          <span className="relative z-[1] flex flex-col items-center justify-center gap-1 px-0.5">
            {isLoading && loadingType === 'checkout' ? (
              <Spinner className="!text-white" />
            ) : (
              <LogOut className="w-6 h-6 stroke-[3] text-white" />
            )}
            <span className={armed ? 'text-[10.5px] leading-tight text-center' : 'text-base'}>
              {isLoading && loadingType === 'checkout' ? '' : armed ? ARMED_LABEL : BASE_LABEL}
            </span>
          </span>
        </button>
        )}
      </div>

      {/* Slam seal — the payoff across the WHOLE receipt. */}
      <div className="receipt-seal-overlay" role="status">
        <div className="receipt-seal text-center">
          <span className="block text-2xl font-black">
            {'\u2713 \u062a\u0645 \u0627\u0644\u062e\u0631\u0648\u062c'}
          </span>
          <span className="block text-xs font-bold text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
            {vehicle.isSubscriber
              ? '\u0645\u0634\u062a\u0631\u0643 \u0634\u0647\u0631\u064a'
              : `${formatArabicDigits(computedCost)} \u062c.\u0645 \u00b7 ${duration}`}
          </span>
        </div>
      </div>
    </div>
  );
});

CheckoutReceipt.displayName = 'CheckoutReceipt';
