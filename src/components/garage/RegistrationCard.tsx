import React, { memo, useCallback, useDeferredValue, useMemo, useState, useRef, useEffect } from 'react';
import { Delete, Loader2 } from 'lucide-react';
import { getCleanPlate, getRawPlate, getPlateParts, isPlateValid, formatArabicDigits } from '../../utils/plates';
import { Garage, Vehicle } from '../../types';
import { LicensePlateKeyboard } from './LicensePlateKeyboard';
import { FitText } from '../ui/FitText';
import { vehicleService } from '../../services';

interface RegistrationCardProps {
  isInputFocused: boolean;
  setIsInputFocused: (val: boolean) => void;
  plateInputRef: React.RefObject<HTMLInputElement>;
  garage: Garage;
  handleCheckIn: (type: 'hourly' | 'overnight', plateValue: string) => Promise<string | null>;
  onCheckOut: (vehicle: Vehicle) => void;
  closeKeyboard: () => void;
  inputRef: React.RefObject<HTMLDivElement>;
  isLoading?: boolean;
  /** PERF (owner plan 2026-12-01): Worker-confirmed echo of inside
   *  vehicles from useVehicleOperations — powers the instant (zero-debounce,
   *  zero-read) red checkout button for plates this device checked in. */
  knownInsideVehicles?: Vehicle[];
}

/** Debounce for the server plate lookup — one read fires after the
 *  keystrokes settle, not one read per letter. The instant-lookup echo
 *  below answers BEFORE this debounce with zero reads; the server lookup
 *  remains the authoritative verification for every valid typed plate. */
const PLATE_LOOKUP_DEBOUNCE_MS = 250;

export const RegistrationCard = memo(({
  isInputFocused,
  setIsInputFocused,
  plateInputRef: _plateInputRef,
  garage,
  handleCheckIn,
  onCheckOut,
  closeKeyboard,
  inputRef,
  isLoading = false,
  knownInsideVehicles
}: RegistrationCardProps) => {
  // Pure state — no <input> element. Like the logout keypad: buttons → state.
  // This eliminates: hidden input sync, onChange handler, onMouseDown
  // preventDefault, native keyboard fighting, focus management overhead.
  const [newPlateNumber, setNewPlateNumber] = useState<string>('');
  const [isDebouncing, setIsDebouncing] = React.useState(false);
  const isSubmittingRef = useRef(false);

  // READS (PR2, 2026-11-23): the inside-car check is now a server lookup
  // instead of the always-on vehicles stream. The vehicle doc ID IS the
  // normalized plate (see vehicleService.getVehicleDocOnce), so each
  // complete-plate lookup is exactly 1 Firestore read, fired 250ms after
  // the keystrokes settle. Previously the app streamed EVERY car inside
  // (1 read per car at every login + a read per change) just to power
  // this check and the now-retired cars-inside list.
  //
  // Race safety: a generation counter discards responses that arrive after
  // the plate changed again (backspace → retype), and the debounce timer is
  // cleared on every keystroke so mid-typing states never fire a read.
  const [insideVehicleForPlate, setInsideVehicleForPlate] = useState<Vehicle | null>(null);
  const lookupGenerationRef = useRef(0);

  // PERF (owner plan 2026-12-01, instant zero-delay checkout lookup):
  // O(1) Map keyed by the normalized plate raw (the vehicle doc ID). Built
  // with useMemo and rebuilt only when the echo list itself changes (a
  // Worker-confirmed check-in / check-out / delete) — NOT on keystrokes.
  // The keystroke handler does a synchronous Map.get() so the red checkout
  // button appears on the same beat as the keystroke, with no debounce and
  // no network wait. The debounced server verification below still runs
  // afterwards for every valid plate (same 1 read as before), so a stale
  // echo is corrected by the server response.
  const knownInsideMap = useMemo(() => {
    const map = new Map<string, Vehicle>();
    for (const v of knownInsideVehicles ?? []) {
      if (v?.plateNumberRaw && v.status === 'inside') map.set(v.plateNumberRaw, v);
    }
    return map;
  }, [knownInsideVehicles]);

  // Memoize plate parsing — previously getPlateParts was called 4+ times
  // and getRawPlate/isPlateValid ran in an inline IIFE on every render
  // (i.e. on every keystroke into the plate input).
  // PERF (audit 2026-11-08): deferred so the expensive downstream renders
  // (FitText re-fit, submit-button enable/disable, existing-vehicle lookup)
  // don't block the next keystroke. React batches them into the next frame.
  const deferredPlate = useDeferredValue(newPlateNumber);
  const plateParts = useMemo(() => getPlateParts(deferredPlate), [deferredPlate]);
  const rawPlate = useMemo(() => getRawPlate(deferredPlate), [deferredPlate]);
  const isPlateValidMemo = useMemo(() => isPlateValid(deferredPlate), [deferredPlate]);

  useEffect(() => {
    // Only complete, valid plates are worth a read. Anything else resets
    // the action area to the ساعة/مبيت buttons (same as the old map miss).
    // The instant-lookup echo has already answered synchronously in the
    // keystroke handler when it could; this server verification remains
    // the authoritative answer for every valid typed plate (1 read, same
    // as before the echo existed).
    if (!garage?.id || !isPlateValidMemo || !rawPlate) {
      lookupGenerationRef.current += 1; // invalidate any in-flight lookup
      setInsideVehicleForPlate(null);
      return;
    }
    const generation = ++lookupGenerationRef.current;
    const timer = setTimeout(async () => {
      try {
        const doc = await vehicleService.getVehicleDocOnce(garage.id, rawPlate);
        if (lookupGenerationRef.current !== generation) return; // a newer lookup superseded this one
        setInsideVehicleForPlate(doc && doc.status === 'inside' ? doc : null);
      } catch {
        // Lookup failure must never block check-in — the buttons stay
        // available and the server-side ALREADY_INSIDE guard is the backstop.
        if (lookupGenerationRef.current === generation) setInsideVehicleForPlate(null);
      }
    }, PLATE_LOOKUP_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [garage?.id, isPlateValidMemo, rawPlate]);

  // Rate display layout — which check-in buttons to show
  const hourlyPrice = Number(garage?.hourlyRate) || 0;
  const overnightPrice = Number(garage?.overnightRate) || 0;
  const showBoth = (hourlyPrice > 0 && overnightPrice > 0) || (hourlyPrice <= 0 && overnightPrice <= 0);
  const showOnlyHourly = hourlyPrice > 0 && overnightPrice <= 0;
  const showOnlyOvernight = hourlyPrice <= 0 && overnightPrice > 0;

  const handleGuardedCheckIn = async (type: 'hourly' | 'overnight') => {
    if (isDebouncing || isLoading || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsDebouncing(true);
    setTimeout(() => setIsDebouncing(false), 300);
    closeKeyboard();
    // UX (owner report 2026-11-12): clear the draft BEFORE the await, not
    // after. During the submit window the vehicles list gains the checked-in
    // car — whichever lands first, the Worker response (setVehicles in
    // handleCheckIn) or the Firestore snapshot — while the typed plate was
    // still in the draft. existingVehicleForPlate then matched the
    // just-checked-in car and the card flipped to the red
    // "السيارة موجودة حالياً بالداخل" checkout button mid-submit, which
    // operators read as "the app says I checked in twice". With the draft
    // empty for the whole in-flight window, no intermediate render can flip
    // the action area. The restore contract is unchanged: a non-null return
    // puts the plate back (warnings, retryable errors).
    const submittedPlate = newPlateNumber;
    setNewPlateNumber('');
    const restorePlate = await handleCheckIn(type, submittedPlate);
    isSubmittingRef.current = false;
    if (restorePlate) {
      applyPlateChange(restorePlate);
    }
  };

  const handleGuardedCheckOut = (vehicle: Vehicle) => {
    if (isDebouncing || isLoading) return;
    setIsDebouncing(true);
    setTimeout(() => setIsDebouncing(false), 300);
    closeKeyboard();
    setNewPlateNumber('');
    onCheckOut(vehicle);
  };

  // No hidden <input> sync needed — pure button → state like logout keypad.

  React.useEffect(() => {
    const handleOutsideClick = (e: MouseEvent | TouchEvent) => {
      // Don't close if they click inside the card containing the keyboard
      if (
        isInputFocused && 
        inputRef.current && 
        !inputRef.current.contains(e.target as Node)
      ) {
        setIsInputFocused(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('touchstart', handleOutsideClick, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('touchstart', handleOutsideClick);
    };
  }, [isInputFocused, setIsInputFocused, inputRef]);

  // PERF (owner plan 2026-12-01): one canonical draft-update path. Besides
  // updating the draft it synchronously checks the instant-lookup echo Map
  // — the red checkout button state is decided IN the keystroke handler,
  // same beat as the key press, with zero debounce and zero reads.
  const applyPlateChange = useCallback((next: string) => {
    // Use getCleanPlate (display-safe, preserves Alef variants like أ)
    // NOT getRawPlate (which normalizes أ → ا for server-side matching).
    // Pre-fix: this called getRawPlate first, which normalized أ → ا,
    // then passed the normalized result to getCleanPlate — so the display
    // always showed ا instead of the typed أ.
    const clean = getCleanPlate(next);
    setNewPlateNumber(clean);
    const raw = getRawPlate(clean);
    setInsideVehicleForPlate(
      raw && isPlateValid(clean)
        ? knownInsideMap.get(raw) ?? null
        : null,
    );
  }, [knownInsideMap]);

  // PERF (audit 2026-11-08): memoized so LicensePlateKeyboard's memo
  // doesn't bail out on every render (which would re-render all 19 keys).
  const handleVirtualKeyPress = useCallback((key: string) => {
    applyPlateChange(newPlateNumber + key);
  }, [newPlateNumber, applyPlateChange]);

  return (
    <div
      ref={inputRef}
      className={`bg-[#faf9f6] dark:bg-slate-900 rounded-[2rem] border relative shrink-0 p-4 md:p-8 max-w-md md:max-w-2xl lg:max-w-3xl xl:max-w-4xl mx-auto w-full ${
        isInputFocused
          ? 'border-slate-900 dark:border-slate-700'
          : 'border-slate-200 dark:border-slate-800'
      } ${isLoading ? 'pointer-events-none opacity-50' : ''}`}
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
                  applyPlateChange(newPlateNumber.slice(0, -1));
                }}
                aria-label="حذف آخر حرف"
                className="tactile-press touch-manipulation absolute bg-red-500 text-white rounded-2xl flex items-center justify-center focus-visible:ring-2 focus-visible:ring-white -top-3 -left-3 w-11 h-11 min-w-[44px] min-h-[44px] md:w-16 md:h-16 md:-top-6 md:-left-6 z-50 cursor-pointer "
              >
                <Delete className="w-6 h-6 md:w-8 md:h-8" />
              </button>
            )}
            
            <div className="relative h-28 sm:h-36 md:h-52 lg:h-60 overflow-hidden cursor-pointer" onClick={() => { if (isLoading) return; setIsInputFocused(true); }}>
              <span id="registration-plate-input-description" className="sr-only">
                استخدم لوحة المفاتيح الظاهرة لإدخال أحرف وأرقام اللوحة المصرية.
              </span>

              <div className={`absolute inset-0 w-full h-full bg-white border-slate-900 rounded-xl overflow-hidden flex flex-col z-10 ${
                isInputFocused ? 'border-[3px] ring-2 ring-blue-500/20' : 'border-2 md:border-[3px]'
              }`} dir="ltr" role="textbox" aria-label="رقم لوحة السيارة" aria-describedby="registration-plate-input-description">
                {/* Authentic Egyptian Plate Header */}
                <div className="flex items-center justify-between px-3 sm:px-6 font-black bg-[#0057b7] text-white shrink-0 h-8 sm:h-11 md:h-14 border-b-2 border-slate-900/20 select-none">
                  {/* Left Screw Rivet */}
                  <div className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 rounded-full bg-gradient-to-tr from-slate-400 to-slate-100 border border-slate-600/40 inline-block" />
                  </div>

                  {/* Right Screw Rivet */}
                  <div className="flex items-center gap-2">
                    <span className="w-2.5 h-2.5 sm:w-3.5 sm:h-3.5 rounded-full bg-gradient-to-tr from-slate-400 to-slate-100 border border-slate-600/40 inline-block" />
                  </div>
                </div>

                {/* Plate Content */}
                <div className="flex-1 flex items-center justify-between bg-[#ffffff] overflow-hidden">
                  {/* Numbers Section (Left) */}
                  <div className="flex-1 h-full min-w-0 flex justify-center items-center px-2">
                    <FitText
                      minFontSize={14}
                      className={`font-mono font-black text-slate-950 tracking-tighter text-center tabular-nums ${
                        newPlateNumber 
                          ? (plateParts.numbers.length >= 4
                              ? 'text-3xl sm:text-6xl md:text-7xl lg:text-8xl'
                              : 'text-4xl sm:text-7xl md:text-8xl lg:text-9xl') 
                          : 'text-2xl sm:text-4xl md:text-5xl text-slate-300 font-sans font-normal'
                      }`}
                    >
                      {formatArabicDigits(plateParts.numbers)}
                    </FitText>
                  </div>

                  {/* Vertical Divider */}
                  <div className="w-[2px] md:w-[3px] h-[70%] bg-slate-300 rounded-full" />

                  {/* Letters Section (Right) */}
                  <div className="flex-1 h-full min-w-0 flex justify-center items-center px-2" dir="rtl">
                    <FitText
                      minFontSize={14}
                      className={`font-black text-slate-950 text-center ${
                        newPlateNumber
                          ? (plateParts.letters.length >= 4
                              ? 'text-2xl sm:text-4xl md:text-5xl lg:text-6xl tracking-normal'
                              : 'text-4xl sm:text-6xl md:text-7xl lg:text-8xl tracking-[0.1em]') 
                          : 'text-2xl sm:text-4xl md:text-5xl text-slate-300 font-sans font-normal'
                      }`}
                    >
                      {plateParts.letters ? (
                        plateParts.letters.split('').map((char, idx) => (
                          <span 
                            key={idx} 
                            className={`inline-block select-none ${plateParts.letters.length >= 4 ? 'mx-[0.125em]' : 'mx-[0.25em]'}`}
                          >
                            {char}
                          </span>
                        ))
                      ) : null}
                    </FitText>
                  </div>
                </div>
 
                {/* Fixed Cursor Line */}
                {isInputFocused && (
                  <div className="absolute bottom-1.5 md:bottom-3 left-1/2 -translate-x-1/2 w-12 md:w-20 h-1 md:h-1.5 bg-blue-600 rounded-full" />
                )}
              </div>
            </div>
            {insideVehicleForPlate ? (
              <div className="overflow-hidden mt-2 plate-checkout-in">
                <button
                  disabled={isLoading || isDebouncing}
                  onClick={() => handleGuardedCheckOut(insideVehicleForPlate)}
                  className="tactile-press touch-manipulation w-full py-4 md:py-8 bg-red-500 text-white rounded-2xl md:rounded-[2rem] flex flex-col items-center justify-center gap-1 md:gap-2 focus-visible:ring-2 focus-visible:ring-white md:scale-[1.01] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <div className="text-lg md:text-2xl font-black tracking-tight flex items-center justify-center gap-2">
                    {(isLoading || isDebouncing) ? <Loader2 className="w-5 h-5 md:w-6 md:h-6 text-white animate-spin" /> : 'إصدار فاتورة خروج'}
                  </div>
                  <span className="text-[10px] md:text-sm opacity-90 font-bold uppercase tracking-widest">السيارة موجودة حالياً بالداخل</span>
                </button>
              </div>
            ) : (isInputFocused || (newPlateNumber && isPlateValidMemo)) ? (
                  <div className="overflow-hidden">
                    <div className="flex gap-4 mt-1">
                      {(showBoth || showOnlyHourly) && (
                        <button 
                          disabled={!isPlateValidMemo || isLoading || isDebouncing}
                          onClick={() => handleGuardedCheckIn('hourly')}
                          className={`tactile-press touch-manipulation ${showOnlyHourly ? 'w-full' : 'flex-1'} py-4 md:py-8 rounded-2xl md:rounded-[2rem] flex flex-col items-center justify-center gap-1 md:gap-2 focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                            isPlateValidMemo && !isLoading && !isDebouncing
                              ? 'bg-white dark:bg-slate-900 border-2 md:border-3 border-slate-900 dark:border-slate-100 text-slate-900 dark:text-slate-100 ' 
                              : 'bg-slate-100 dark:bg-slate-800/40 border-2 border-slate-200 dark:border-slate-800/80 text-slate-400 dark:text-slate-600 cursor-not-allowed opacity-50'
                          }`}
                        >
                          <div className="text-base md:text-2xl uppercase tracking-tight font-black flex items-center justify-center gap-2">
                            {(isLoading || isDebouncing) ? <Loader2 className="w-5 h-5 md:w-6 md:h-6 animate-spin" /> : 'ساعة'}
                          </div>
                          <span className={`text-[10px] md:text-xs font-black tracking-widest whitespace-nowrap ${
                            isPlateValidMemo ? 'text-slate-500 dark:text-slate-300' : 'text-slate-400/70 dark:text-slate-700'
                          }`}>
                            <span className="font-mono">{formatArabicDigits(garage?.hourlyRate ?? 0)}</span> ج.م / ساعة
                          </span>
                        </button>
                      )}
                      {(showBoth || showOnlyOvernight) && (
                        <button 
                          disabled={!isPlateValidMemo || isLoading || isDebouncing}
                          onClick={() => handleGuardedCheckIn('overnight')}
                          className={`tactile-press touch-manipulation ${showOnlyOvernight ? 'w-full' : 'flex-1'} py-4 md:py-8 rounded-2xl md:rounded-[2rem] flex flex-col items-center justify-center gap-1 md:gap-2 focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                            isPlateValidMemo && !isLoading && !isDebouncing
                              ? 'bg-emerald-600 dark:bg-emerald-600 border-2 md:border-3 border-emerald-700 dark:border-emerald-500 text-white font-black ' 
                              : 'bg-slate-100 dark:bg-slate-800/40 border-2 border-slate-200 dark:border-slate-800/80 text-slate-400 dark:text-slate-600 cursor-not-allowed opacity-50'
                          }`}
                        >
                          <div className="text-base md:text-2xl uppercase tracking-tight font-black flex items-center justify-center gap-2">
                            {(isLoading || isDebouncing) ? <Loader2 className="w-5 h-5 md:w-6 md:h-6 animate-spin" /> : 'مبيت'}
                          </div>
                          <span className={`text-[10px] md:text-xs font-black tracking-widest whitespace-nowrap ${
                            isPlateValidMemo ? 'text-slate-950/80 dark:text-slate-950/85' : 'text-slate-400/70 dark:text-slate-700'
                          }`}>
                            <span className="font-mono">{formatArabicDigits(garage?.overnightRate ?? 0)}</span> ج.م مبيت
                          </span>
                        </button>
                      )}
                    </div>

                    {isInputFocused && (
                      <div className="mt-4 md:mt-8">
                        <LicensePlateKeyboard 
                          onKeyPress={handleVirtualKeyPress}
                          currentValue={newPlateNumber}
                        />
                      </div>
                    )}
                  </div>
            ) : null}
          </div>
        </div>
    </div>
  );
});
