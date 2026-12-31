import React, { memo, useDeferredValue, useEffect, useMemo, useState, useRef } from 'react';
import { Delete } from 'lucide-react';
import { getPlateParts, getRawPlate, isPlateValid } from '../../utils/plates';
import { Garage, Vehicle } from '../../types';
import { LicensePlateKeyboard } from './LicensePlateKeyboard';
import { CheckoutReceipt } from "./CheckoutReceipt";
import { PlateDisplay } from './PlateDisplay';
import { CheckInRateButtons } from './CheckInRateButtons';
import { GHOST_POOL_SIZE, GHOST_BASE } from './ghostFlight';
import { selectGarageRates } from '../../../shared/domain/garageRates';
import { usePlateAnimations } from './usePlateAnimations';
import { usePlateLookup } from './usePlateLookup';

interface RegistrationCardProps {
  isInputFocused: boolean;
  setIsInputFocused: (val: boolean) => void;
  plateInputRef: React.RefObject<HTMLInputElement | null>;
  garage: Garage;
  handleCheckIn: (type: 'hourly' | 'overnight', plateValue: string) => Promise<string | null>;
  /** In-place checkout receipt (owner pick C, 2026-12-05): the parent
   *  wires these to the vehicle-ops context (set selectedVehicle,
   *  then confirmCheckOut / handleDeleteVehicle) — checkout happens
   *  in-place on the receipt for the garage flow. */
  onConfirmCheckOut: (vehicle: Vehicle) => void;
  onDeleteVehicle: (vehicle: Vehicle) => void;
  closeKeyboard: () => void;
  inputRef: React.RefObject<HTMLDivElement | null>;
  isLoading?: boolean;
  loadingType?: string | null;
  /** PERF (owner plan 2026-12-01): Worker-confirmed echo of inside
   *  vehicles from useVehicleOperations — powers the instant (zero-debounce,
   *  zero-read) red checkout button for plates this device checked in. */
  knownInsideVehicles?: Vehicle[];
  /** Forwarded to CheckoutReceipt's tap-guard (0 disables; tests). */
  receiptCoolDownMs?: number;
}

/** RegistrationCard — layout and composition only. The plate draft state,
 *  the inside-vehicle lookup (usePlateLookup), and every plate animation
 *  (usePlateAnimations) live in their own hooks so this file stays small
 *  and easy to change. Behavior is unchanged. */
export const RegistrationCard = memo(({
  isInputFocused,
  setIsInputFocused,
  plateInputRef: _plateInputRef,
  garage,
  handleCheckIn,
  onConfirmCheckOut,
  onDeleteVehicle,
  closeKeyboard,
  inputRef,
  isLoading = false,
  loadingType = null,
  knownInsideVehicles,
  receiptCoolDownMs
}: RegistrationCardProps) => {
  // Pure state — no <input> element. Like the logout keypad: buttons → state.
  const [newPlateNumber, setNewPlateNumber] = useState<string>('');
  const [isDebouncing, setIsDebouncing] = React.useState(false);
  const isSubmittingRef = useRef(false);
  const plateCardRef = useRef<HTMLDivElement | null>(null);

  // Memoize plate parsing — deferred so the expensive downstream renders
  // (FitText re-fit, submit-button enable/disable, existing-vehicle lookup)
  // don't block the next keystroke. React batches them into the next frame.
  const deferredPlate = useDeferredValue(newPlateNumber);
  const plateParts = useMemo(() => getPlateParts(deferredPlate), [deferredPlate]);
  const rawPlate = useMemo(() => getRawPlate(deferredPlate), [deferredPlate]);
  const isPlateValidMemo = useMemo(() => isPlateValid(deferredPlate), [deferredPlate]);

  const { insideVehicleForPlate, applyPlateChange, clearInsideVehicle } = usePlateLookup({
    setNewPlateNumber,
    garageId: garage?.id,
    isPlateValid: isPlateValidMemo,
    rawPlate,
    knownInsideVehicles,
  });

  const {
    hiddenSlots,
    slotRefs,
    numHalfRef,
    letHalfRef,
    ghostRefs,
    handleVirtualKeyPress,
    handleDelete,
    shakeHalf,
    launchWindFall,
    cancelWindFall,
    resetPlateAnimation,
  } = usePlateAnimations({ newPlateNumber, applyPlateChange });

  // Package model: check-in buttons stay available whenever the package is
  // active. An expired package refuses check-ins with PACKAGE_EXPIRED (the
  // server or the offline notebook answers), while check-outs always work.
  const {
    hourlyRate: hourlyPrice,
    overnightRate: overnightPrice,
    hasPaidRate,
    showBoth,
    showOnlyHourly,
    showOnlyOvernight
  } = selectGarageRates(garage?.hourlyRate, garage?.overnightRate);

  const handleGuardedCheckIn = async (type: 'hourly' | 'overnight') => {
    if (isDebouncing || isLoading || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsDebouncing(true);
    setTimeout(() => setIsDebouncing(false), 300);
    closeKeyboard();
    // UX (owner report 2026-11-12): clear the draft BEFORE the await, not
    // after. With the draft empty for the whole in-flight window, no
    // intermediate render can flip the action area to a confusing
    // mid-submit state. The restore contract is unchanged: a non-null
    // return puts the plate back (warnings, retryable errors).
    const submittedPlate = newPlateNumber;
    const plateOrigin = plateCardRef.current?.getBoundingClientRect() ?? null;
    setNewPlateNumber('');
    resetPlateAnimation();
    // Owner videos (issue #1148, 2026-12-16): the fall is pure decoration and
    // launches on the same beat as the tap. A retryable failure restores the
    // plate (below) and sweeps the copy away.
    if (submittedPlate && plateOrigin) {
      launchWindFall(submittedPlate, plateOrigin);
    }
    const restorePlate = await handleCheckIn(type, submittedPlate).finally(() => { isSubmittingRef.current = false; });
    if (restorePlate) {
      cancelWindFall();
      applyPlateChange(restorePlate);
    }
  };

  const handleGuardedCheckOut = (vehicle: Vehicle) => {
    if (isDebouncing || isLoading) return;
    setIsDebouncing(true);
    setTimeout(() => setIsDebouncing(false), 300);
    closeKeyboard();
    setNewPlateNumber('');
    clearInsideVehicle();
    resetPlateAnimation();
    onConfirmCheckOut(vehicle);
  };

  // In-place delete (entry-error window) — same draft-clearing contract as
  // the checkout above: the card resets at action start, not after the await.
  const handleGuardedDelete = (vehicle: Vehicle) => {
    if (isDebouncing || isLoading) return;
    setIsDebouncing(true);
    setTimeout(() => setIsDebouncing(false), 300);
    closeKeyboard();
    setNewPlateNumber('');
    clearInsideVehicle();
    resetPlateAnimation();
    onDeleteVehicle(vehicle);
  };

  // No hidden <input> sync needed — pure button → state like logout keypad.
  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent | TouchEvent) => {
      // Don't close if they click inside the card containing the keyboard
      if (
        isInputFocused &&
        inputRef.current &&
        !inputRef.current.contains(e.target as Node)
      ) {
        // Owner rule (2026-12-17): outside taps never disturb the keypad
        // process while a plate draft exists — the dashboard only comes
        // back when a button is tapped or the draft is fully deleted.
        if (newPlateNumber) return;
        setIsInputFocused(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('touchstart', handleOutsideClick, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('touchstart', handleOutsideClick);
    };
  }, [isInputFocused, setIsInputFocused, inputRef, newPlateNumber]);

  return (
    <div
      ref={inputRef}
      className={`bg-white dark:bg-slate-900 rounded-[20px] border relative shrink-0 p-4 md:p-8 max-w-md md:max-w-2xl lg:max-w-3xl xl:max-w-4xl mx-auto w-full shadow-[0_4px_12px_rgba(13,23,34,0.16)] ${
        isInputFocused
          ? 'border-[#0d1722] dark:border-slate-700'
          : 'border-[rgba(13,23,34,0.22)] dark:border-slate-800'
      } ${isLoading ? 'pointer-events-none' : ''}`}
    >
      <div className="relative">

          <div className="flex flex-col gap-3 relative z-10">
            {newPlateNumber && (
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  handleDelete();
                }}
                aria-label="حذف آخر حرف"
                className="tactile-press touch-manipulation absolute bg-red-500 text-white rounded-2xl flex items-center justify-center focus-visible:ring-2 focus-visible:ring-white -top-3 -left-3 w-11 h-11 min-w-[44px] min-h-[44px] md:w-16 md:h-16 md:-top-6 md:-left-6 z-50 cursor-pointer "
              >
                <Delete className="w-6 h-6 md:w-8 md:h-8" />
              </button>
            )}

            <PlateDisplay
              plateParts={plateParts}
              hiddenSlots={hiddenSlots}
              isInputFocused={isInputFocused}
              isPlateValid={isPlateValidMemo}
              onActivate={() => { if (!isLoading) setIsInputFocused(true); }}
              plateCardRef={plateCardRef}
              numHalfRef={numHalfRef}
              letHalfRef={letHalfRef}
              slotRefs={slotRefs}
            />
            {insideVehicleForPlate ? (
              <CheckoutReceipt
                vehicle={insideVehicleForPlate}
                garage={garage}
                onConfirm={handleGuardedCheckOut}
                onDelete={handleGuardedDelete}
                isLoading={isLoading}
                loadingType={loadingType}
                coolDownMs={receiptCoolDownMs}
              />
            ) : (isInputFocused || (newPlateNumber && isPlateValidMemo)) ? (
                  <div className="overflow-hidden">
                    {hasPaidRate ? (
                      <CheckInRateButtons
                        hourlyRate={hourlyPrice}
                        overnightRate={overnightPrice}
                        showBoth={showBoth}
                        showOnlyHourly={showOnlyHourly}
                        showOnlyOvernight={showOnlyOvernight}
                        isPlateValid={isPlateValidMemo}
                        isLoading={isLoading}
                        isDebouncing={isDebouncing}
                        onCheckIn={handleGuardedCheckIn}
                      />
                    ) : (
                      <p className="mt-1 py-4 text-center text-sm font-bold text-slate-500">
                        {'لم تُحدّد تعريفة لهذا الجراج'}
                      </p>
                    )}

                    {isInputFocused && (
                      <div className="mt-4 md:mt-8">
                        <LicensePlateKeyboard
                          onKeyPress={handleVirtualKeyPress}
                          onBlockedPress={shakeHalf}
                          currentValue={newPlateNumber}
                        />
                      </div>
                    )}
                  </div>
            ) : null}
          </div>
        </div>

      {/* Fly-to-plate ghost pool: 6 pre-created invisible overlay elements.
          Nothing is created or destroyed on taps (zero GC on 2017 Android).
          GPU-only transforms, flat, non-interactive. */}
      <div aria-hidden="true">
        {Array.from({ length: GHOST_POOL_SIZE }, (_, i) => (
          <div key={i} ref={(el) => { ghostRefs.current[i] = el; }} className={GHOST_BASE} />
        ))}
      </div>
    </div>
  );
});
