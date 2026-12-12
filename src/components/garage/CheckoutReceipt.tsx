import { memo, useRef, useState, useEffect, type PointerEvent as ReactPointerEvent } from 'react';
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

export const HOLDING_LABEL = '\u0627\u0633\u062a\u0645\u0631 \u0628\u0627\u0644\u0636\u063a\u0637\u2026';
export const HOLD_CHECKOUT_ARIA = '\u0627\u0636\u063a\u0637 \u0645\u0637\u0648\u0651\u0644\u0627\u064b \u0663 \u062b\u0648\u0627\u0646\u064d \u0644\u0644\u062e\u0631\u0648\u062c';
export const HOLD_DELETE_ARIA = '\u0627\u0636\u063a\u0637 \u0645\u0637\u0648\u0651\u0644\u0627\u064b \u0665 \u062b\u0648\u0627\u0646\u064d \u0644\u062d\u0630\u0641 \u0627\u0644\u0633\u064a\u0627\u0631\u0629';

const DEFAULT_TAP_COOL_DOWN_MS = 700;

const BASE_LABEL = '\u062e\u0631\u0648\u062c';

// PR O3 (owner design 2026-12-12): hold-to-confirm durations. One
// continuous press fires the action — checkout 3s, delete 5s (extra
// safety for the irreversible one).
const HOLD_CONFIRM_CHECKOUT_MS = 3000;
const HOLD_CONFIRM_DELETE_MS = 5000;

/**
 * CheckoutReceipt — the in-place checkout ticket.
 *
 * PR O3 (2026-12-12, owner live redesign): hold-to-confirm. One continuous
 * press fires the action — checkout 3s, delete 5s. No arm state, no
 * double-tap, nothing to double-trigger. The SVG ring overlay (PR O/O2)
 * is the visible countdown of the hold: it fills only while the finger is
 * down (CSS keyframes run on insertion; lifting the finger unmounts it).
 * The green confirm seal is untouched.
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

  const [stamped, setStamped] = useState(false);
  const [cooling, setCooling] = useState(coolDownMs > 0);
  // PR O3: which action's button the finger is currently pressing
  // (null = none). Lifting the finger early cancels everything.
  const [holding, setHolding] = useState<null | 'checkout' | 'delete'>(null);
  const holdTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isHoldingCheckout = holding === 'checkout';
  const isHoldingDelete = holding === 'delete';

  useEffect(() => {
    if (coolDownMs <= 0) return;
    const t = setTimeout(() => setCooling(false), coolDownMs);
    return () => clearTimeout(t);
  }, [coolDownMs]);

  useEffect(() => () => {
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
  }, []);

  // PR O3: hold-to-confirm. pointerdown starts the hold (and the ring
  // fill); the timer fires the action exactly once at full duration;
  // pointerup/leave/cancel clears it. preventDefault suppresses the
  // long-press text-selection / context-menu behaviors on touch devices.
  const startHold = (action: 'checkout' | 'delete', e: ReactPointerEvent) => {
    if (cooling || isLoading || stamped) return;
    if (action === 'delete' && !canDelete) return;
    e.preventDefault();
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    setHolding(action);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      setHolding(null);
      if (action === 'checkout') {
        setStamped(true);
        onConfirm(vehicle);
      } else {
        onDelete(vehicle);
      }
    }, action === 'checkout' ? HOLD_CONFIRM_CHECKOUT_MS : HOLD_CONFIRM_DELETE_MS);
  };

  const cancelHold = () => {
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = null;
    setHolding(null);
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
          onPointerDown={(e) => startHold('delete', e)}
          onPointerUp={cancelHold}
          onPointerLeave={cancelHold}
          onPointerCancel={cancelHold}
          onContextMenu={(e) => e.preventDefault()}
          disabled={isLoading || !canDelete}
          aria-label={isHoldingDelete ? HOLDING_LABEL : HOLD_DELETE_ARIA}
          className={`receipt-armable tactile-press touch-manipulation relative overflow-hidden ${isFreeGraceExit ? 'flex-1 min-h-[64px]' : 'flex-[0.8_1_0%] min-h-[52px]'} rounded-xl font-black flex flex-col items-center justify-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed bg-slate-900 dark:bg-slate-700 text-white`}
        >
          {isHoldingDelete && (
            <svg
              className="receipt-ring-overlay receipt-ring-overlay--delete"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect
                x="2" y="2" width="96" height="96" rx="12"
                fill="none"
                stroke="#dc2626"
                strokeWidth="3"
                pathLength="1"
                strokeDasharray={1}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}
          {isLoading && loadingType === 'delete' ? (
            <Spinner className="!text-white relative z-[1]" />
          ) : (
            <Trash2 className="w-5 h-5 relative z-[1]" />
          )}
          <span className="text-[10px] leading-tight text-center relative z-[1]">{isHoldingDelete ? HOLDING_LABEL : 'حذف'}</span>
        </button>
        {!isFreeGraceExit && (
        <button
          onPointerDown={(e) => startHold('checkout', e)}
          onPointerUp={cancelHold}
          onPointerLeave={cancelHold}
          onPointerCancel={cancelHold}
          onContextMenu={(e) => e.preventDefault()}
          disabled={isLoading}
          aria-label={isHoldingCheckout ? HOLDING_LABEL : HOLD_CHECKOUT_ARIA}
          className="receipt-armable tactile-press touch-manipulation relative overflow-hidden flex-1 min-h-[64px] rounded-xl text-white font-black flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed bg-amber-500"
        >
          {/* PR O3: the ring IS the hold progress. It mounts on pointerdown
              (CSS keyframes run on insertion — the PR O2 lesson) and
              unmounts on release, resetting the fill. stroke-dashoffset is
              GPU-contract legal. pathLength="1" so dasharray is 1, offset
              goes 1 → 0. */}
          {isHoldingCheckout && (
            <svg
              className="receipt-ring-overlay receipt-ring-overlay--checkout"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect
                x="2" y="2" width="96" height="96" rx="12"
                fill="none"
                stroke="#d97706"
                strokeWidth="3"
                pathLength="1"
                strokeDasharray={1}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}
          <span className="relative z-[1] flex flex-col items-center justify-center gap-1 px-0.5">
            {isLoading && loadingType === 'checkout' ? (
              <Spinner className="!text-white" />
            ) : (
              <LogOut className="w-6 h-6 stroke-[3] text-white" />
            )}
            <span className={isHoldingCheckout ? 'text-[10.5px] leading-tight text-center' : 'text-base'}>
              {isLoading && loadingType === 'checkout' ? '' : isHoldingCheckout ? HOLDING_LABEL : BASE_LABEL}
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
