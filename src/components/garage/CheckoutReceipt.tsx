import { memo, useRef, useState, useEffect } from 'react';
import { AlertTriangle, LogOut } from 'lucide-react';
import { EgyptianPlate } from '../ui/EgyptianPlate';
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

/**
 * CheckoutReceipt — the in-place checkout ticket (owner pick, option C,
 * 2026-12-05): when a typed plate matches a car that is inside, the
 * registration card's action strip becomes this receipt instead of the
 * red button + CheckOutModal detour. Same math, same rules, same
 * two-step confirm gesture as the modal — zero extra screens.
 *
 * Rule parity with CheckOutModal (keep both in sync):
 *  - 5-minute entry-error window: delete only (no 0-EGP checkout);
 *    after the window: checkout only. The Worker enforces the same.
 *  - deletion never returns the credit (owner rule 2026-12-04).
 *  - cost preview mirrors the Worker via calculateCost.
 *  - two-step confirm (tap an arrow, then the grown button) so a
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
  const entrantEntityId = garage.id;
  const entrantRole = 'garage';
  const canDelete = vehicle.enteredByEntityId === entrantEntityId && vehicle.enteredByRole === entrantRole;
  const showDeleteButton = isInitialMinute && canDelete;
  const showCheckoutButtons = !isInitialMinute || !canDelete;

  const [confirmingSide, setConfirmingSide] = useState<'left' | 'right' | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const handleButtonClick = (side: 'left' | 'right') => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setConfirmingSide(side);
    timerRef.current = setTimeout(() => setConfirmingSide(null), 10000);
  };

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const cost = calculateCost(vehicle, garage, now);
  const totalMinutes = Math.floor(diffMs / 60000);
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;
  const parts = formatEntryTimeParts(vehicle.entryTime || now, now);

  return (
    <div className="self-contained mt-2 checkout-receipt-in w-full rounded-2xl border-2 border-slate-900 dark:border-black bg-[#faf9f6] dark:bg-slate-900 p-4 flex flex-col gap-3 select-none">
      {/* Ticket header */}
      <div className="flex items-center justify-between border-b border-dashed border-slate-300 dark:border-slate-700 pb-2.5">
        <span className="text-xs font-black text-slate-500 dark:text-slate-400 tracking-wide">
          {'\u0641\u0627\u062a\u0648\u0631\u0629 \u062e\u0631\u0648\u062c'}
        </span>
        <LogOut className="w-4 h-4 text-red-500" aria-hidden="true" />
      </div>

      {/* Plate + cost */}
      <div className="flex items-center justify-between gap-3">
        <div className="shrink-0">
          <EgyptianPlate plateNumber={vehicle.plateNumber} size="sm" hideCountryLabels={true} />
        </div>
        {vehicle.isSubscriber ? (
          <div className="flex flex-col items-end min-w-0">
            <span className="text-base font-black text-emerald-600 dark:text-emerald-400 leading-none">
              {'\u0645\u0634\u062a\u0631\u0643 \u0634\u0647\u0631\u064a'}
            </span>
            <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 mt-1">
              {'\u0645\u0641\u064a\u0634 \u0631\u0633\u0648\u0645 \u062e\u0631\u0648\u062c'}
            </span>
          </div>
        ) : (
          <p className="text-3xl md:text-4xl font-black text-slate-900 dark:text-white font-mono tabular-nums leading-none text-right">
            {formatArabicDigits(cost)}
            <span className="text-xs font-bold text-slate-400"> {'\u062c.\u0645'}</span>
          </p>
        )}
      </div>

      {/* Duration + arrival */}
      <div className="flex items-center justify-between gap-3 text-xs font-bold">
        <span className="text-emerald-600 dark:text-emerald-400 tabular-nums">
          {(() => {
            if (days > 0) return `${formatArabicDigits(days)} ${AR_DAY(days)}${hours > 0 ? ` ${formatArabicDigits(hours)} \u0633` : ''}${minutes > 0 ? ` ${formatArabicDigits(minutes)} \u062f` : ''}`;
            if (hours > 0) return `${formatArabicDigits(hours)} \u0633${minutes > 0 ? ` ${formatArabicDigits(minutes)} \u062f` : ''}`;
            return `${formatArabicDigits(minutes)} \u062f`;
          })()}
        </span>
        <span className="text-slate-400 dark:text-slate-500 flex items-center gap-1.5">
          <span>{parts.main}</span>
          <span className={parts.isToday ? 'text-slate-400 dark:text-slate-500' : 'text-emerald-600 dark:text-emerald-400'}>
            {parts.isToday ? '\u0627\u0644\u064a\u0648\u0645' : parts.sub}
          </span>
        </span>
      </div>

      {/* Entry-error delete banner (5-minute window, entrant only) */}
      {showDeleteButton ? (
        <button
          onClick={() => onDelete(vehicle)}
          disabled={isLoading}
          className="tactile-press touch-manipulation w-full h-12 bg-red-600 text-white rounded-xl font-black text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isLoading && loadingType === 'delete' ? (
            <Spinner className="!text-white" />
          ) : (
            <AlertTriangle className="w-4 h-4" />
          )}
          {isLoading && loadingType === 'delete' ? '\u062c\u0627\u0631\u064a \u062d\u0630\u0641 \u0627\u0644\u0633\u064a\u0627\u0631\u0629...' : '\u0627\u0645\u0633\u062d \u0627\u0644\u0639\u0631\u0628\u064a\u0629 (\u062f\u062e\u0648\u0644 \u063a\u0644\u0637)'}
        </button>
      ) : showCheckoutButtons && (
        confirmingSide ? (
          /* Grown confirm — second step of the two-step gesture. */
          <button
            onClick={() => onConfirm(vehicle)}
            disabled={isLoading}
            aria-label={`\u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629 ${vehicle.plateNumber}`}
            className="tactile-press touch-manipulation w-full h-16 bg-red-500 text-white rounded-xl flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isLoading && loadingType === 'checkout' ? (
              <Spinner className="!text-white" />
            ) : (
              <LogOut className="w-7 h-7 stroke-[3] text-white" />
            )}
          </button>
        ) : (
          /* Two arrows — first step. Both start the same confirmation;
             the side only picks which half was tapped (large-target UX). */
          <div className="flex gap-2.5">
            <button
              onClick={() => handleButtonClick('left')}
              disabled={isLoading}
              aria-label={'\u0628\u062f\u0621 \u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629 \u0645\u0646 \u0627\u0644\u062c\u0627\u0646\u0628 \u0627\u0644\u0623\u064a\u0633\u0631'}
              className="tactile-press touch-manipulation flex-1 h-12 bg-red-500 rounded-xl flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <LogOut className="w-5 h-5 rotate-180 stroke-[3] text-white" />
            </button>
            <button
              onClick={() => handleButtonClick('right')}
              disabled={isLoading}
              aria-label={'\u0628\u062f\u0621 \u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629 \u0645\u0646 \u0627\u0644\u062c\u0627\u0646\u0628 \u0627\u0644\u0623\u064a\u0645\u0646'}
              className="tactile-press touch-manipulation flex-1 h-12 bg-red-500 rounded-xl flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <LogOut className="w-5 h-5 stroke-[3] text-white" />
            </button>
          </div>
        )
      )}
    </div>
  );
});

CheckoutReceipt.displayName = 'CheckoutReceipt';
