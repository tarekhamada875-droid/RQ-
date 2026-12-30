import React, { memo, useCallback, useDeferredValue, useEffect, useMemo, useState, useRef } from 'react';
import { Delete } from 'lucide-react';
import { getCleanPlate, getRawPlate, getPlateParts, isPlateValid, formatArabicDigits } from '../../utils/plates';
import { Garage, Vehicle } from '../../types';
import { LicensePlateKeyboard } from './LicensePlateKeyboard';
import { notebookGetVehicleDoc } from '../../offline/localVehicleService';
import { CheckoutReceipt } from "./CheckoutReceipt";
import { PlateDisplay } from './PlateDisplay';
import { CheckInRateButtons } from './CheckInRateButtons';
import { launchPlateFlight, sweepAllPlateFlights, supportsPlateFlight as supportsFlight, PLATE_FLIGHT_MS } from './plateFlight';
import { FLIGHT_MS, SETTLE_MS, SHRINK_MS, SHAKE_MS, FLIGHT_SCALE, GHOST_POOL_SIZE, GHOST_BASE, isDigitChar, digitCount, letterCount, buildFlightKeyframes, applyGhostLook, releaseGhost, acquireGhost } from './ghostFlight';
import { selectGarageRates } from '../../../shared/domain/garageRates';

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
  // This eliminates: hidden input sync, onChange handler, onMouseDown
  // preventDefault, native keyboard fighting, focus management overhead.
  const [newPlateNumber, setNewPlateNumber] = useState<string>('');
  const [isDebouncing, setIsDebouncing] = React.useState(false);
  const isSubmittingRef = useRef(false);

  // Fly-to-plate: slots hidden while their ghost is in flight (the character
  // is already committed to newPlateNumber — it only becomes visible on
  // impact). inFlightRef maps slotKey → claim id; a delete invalidates the
  // claim so a ghost landing on a freed slot drops silently.
  const [hiddenSlots, setHiddenSlots] = useState<Set<string>>(new Set());
  const inFlightRef = useRef<Map<string, number>>(new Map());
  const claimRef = useRef(0);
  // Typing order across both halves ('n'|'l' per accepted key). newPlateNumber
  // is canonical letters+numbers (getCleanPlate reorders), so the string alone
  // can't answer "which character was typed last" — this stack can. Reset on
  // submit; if a restored plate is edited with an empty stack, delete falls
  // back to the string's last character.
  const typeOrderRef = useRef<Array<'n' | 'l'>>([]);
  const slotRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const numHalfRef = useRef<HTMLDivElement | null>(null);
  const letHalfRef = useRef<HTMLDivElement | null>(null);
  const ghostRefs = useRef<(HTMLDivElement | null)[]>([]);
  const activeAnimsRef = useRef<Set<Animation>>(new Set());
  // .finished guard: cancel() on unmount rejects the animation's finished
  // promise with the expected AbortError — silenced here, not per-call-site.
  const playTracked = useCallback((ghost: HTMLDivElement, keyframes: Keyframe[], options: KeyframeAnimationOptions): Animation => {
    const anim = ghost.animate(keyframes, options);
    activeAnimsRef.current.add(anim);
    anim.finished.catch(() => {});
    return anim;
  }, []);

  // READS (notebook era): the inside-car check reads the phone's own
  // notebook (notebookGetVehicleDoc), fired 250ms after the keystrokes
  // settle. Zero network — the doc IS the normalized plate. Previously the
  // app streamed EVERY car inside from the server just to power this check
  // and the now-retired cars-inside list.
  //
  // Race safety: a generation counter discards responses that arrive after
  // the plate changed again (backspace → retype), and the debounce timer is
  // cleared on every keystroke so mid-typing states never fire a read.
  const [insideVehicleForPlate, setInsideVehicleForPlate] = useState<Vehicle | null>(null);
  const lookupGenerationRef = useRef(0);

  const plateCardRef = useRef<HTMLDivElement | null>(null);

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

  // Package model: check-in buttons stay available whenever the package is
  // active. An expired package refuses check-ins with PACKAGE_EXPIRED (the
  // server or the offline notebook answers), while check-outs always work.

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
        const doc = await notebookGetVehicleDoc(rawPlate);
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

  // Launch the already-committed plate on its wind fall (owner wind system,
  // owner choreography spec 2026-12-16): the plate falls from the input INTO
  // the counter card and vanishes on landing. The counter itself is NOT
  // coupled to the fall anymore (owner decision 2026-12-17: the count must
  // be instant — the freeze gate is deleted as if it never existed), so the
  // fall is pure decoration and can never delay or corrupt the number.
  //
  // Safety net for the DECORATION only: a failsafe sweep at fall-end + 300ms
  // guarantees the copy leaves the screen even if the landing event never
  // arrives, and a check-in that fails before the two measure frames
  // cancels the scheduled fall (a failed check-in used to launch its plate
  // copy anyway, two frames too late to stop).
  const windFallHandleRef = useRef<ReturnType<typeof launchPlateFlight>>(null);
  const windFallPendingRef = useRef<{
    rafIds: number[];
    cancelled: boolean;
    launched: boolean;
  } | null>(null);
  const launchWindFall = useCallback((plate: string, origin: DOMRect) => {
    window.setTimeout(() => {
      windFallHandleRef.current?.sweep();
      windFallHandleRef.current = null;
    }, PLATE_FLIGHT_MS + 300);
    const pending: NonNullable<typeof windFallPendingRef.current> = {
      rafIds: [],
      cancelled: false,
      launched: false,
    };
    windFallPendingRef.current = pending;
    pending.rafIds.push(requestAnimationFrame(() => {
      pending.rafIds.push(requestAnimationFrame(() => {
        if (pending.cancelled) return;
        pending.launched = true;
        const target = document.querySelector('[data-rq-counter]')?.getBoundingClientRect() ?? null;
        let handle: ReturnType<typeof launchPlateFlight> = null;
        try {
          handle = launchPlateFlight({ plate, origin, target });
        } catch {
          handle = null;
        }
        windFallHandleRef.current = handle;
      }));
    }));
  }, []);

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
    // after. During the submit window the vehicles list gains the checked-in
    // car — whichever lands first, the Worker response (setVehicles in
    // handleCheckIn) or the local notebook update — while the typed plate was
    // still in the draft. existingVehicleForPlate then matched the
    // just-checked-in car and the card flipped to the red
    // "السيارة موجودة حالياً بالداخل" checkout button mid-submit, which
    // operators read as "the app says I checked in twice". With the draft
    // empty for the whole in-flight window, no intermediate render can flip
    // the action area. The restore contract is unchanged: a non-null return
    // puts the plate back (warnings, retryable errors).
    const submittedPlate = newPlateNumber;
    const plateOrigin = plateCardRef.current?.getBoundingClientRect() ?? null;
    setNewPlateNumber('');
    typeOrderRef.current = [];
    inFlightRef.current.clear(); // ghosts still flying land onto empty slots and drop
    setHiddenSlots(new Set());
    // Owner videos (issue #1148, 2026-12-16): the fall used to wait behind
    // `await handleCheckIn` — on a real network the plate vanished, a grey
    // veil covered the card for seconds, and the wind moment never came. The
    // local notebook commit is the truth and the copy is pure decoration, so
    // it launches on the same beat as the tap. A retryable failure restores
    // the plate (below) and sweeps the copy away — the operator is never left
    // watching a car fall in that did not fall in.
    if (submittedPlate && plateOrigin) {
      launchWindFall(submittedPlate, plateOrigin);
    }
    const restorePlate = await handleCheckIn(type, submittedPlate).finally(() => { isSubmittingRef.current = false; });
    if (restorePlate) {
      const pending = windFallPendingRef.current;
      if (pending && !pending.launched) {
        pending.cancelled = true;
        for (const id of pending.rafIds) cancelAnimationFrame(id);
      }
      windFallPendingRef.current = null;
      windFallHandleRef.current?.sweep();
      windFallHandleRef.current = null;
      applyPlateChange(restorePlate);
    }
  };

  const handleGuardedCheckOut = (vehicle: Vehicle) => {
    if (isDebouncing || isLoading) return;
    setIsDebouncing(true);
    setTimeout(() => setIsDebouncing(false), 300);
    closeKeyboard();
    setNewPlateNumber('');
    setInsideVehicleForPlate(null);
    typeOrderRef.current = [];
    inFlightRef.current.clear();
    setHiddenSlots(new Set());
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
    setInsideVehicleForPlate(null);
    typeOrderRef.current = [];
    inFlightRef.current.clear();
    setHiddenSlots(new Set());
    onDeleteVehicle(vehicle);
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

  useEffect(() => {
    const anims = activeAnimsRef.current;
    sweepAllPlateFlights();
    const claims = inFlightRef.current;
    return () => {
      for (const a of anims) {
        try { a.cancel(); } catch { /* animation already gone (test stubs) */ }
      }
      anims.clear();
      claims.clear();
    };
  }, []);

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

  const shakeHalf = useCallback((type: 'n' | 'l') => {
    const half = type === 'n' ? numHalfRef.current : letHalfRef.current;
    if (!half || !supportsFlight()) return;
    half.animate([
      { transform: 'translateX(0)' }, { transform: 'translateX(-6px)' },
      { transform: 'translateX(6px)' }, { transform: 'translateX(-6px)' },
      { transform: 'translateX(6px)' }, { transform: 'translateX(0)' }
    ], { duration: SHAKE_MS, easing: 'ease-in-out' });
  }, []);

  const handleVirtualKeyPress = useCallback((key: string, sourceRect?: DOMRect) => {
    // Use getCleanPlate (display-safe, preserves Alef variants like أ)
    // NOT getRawPlate (which normalizes أ → ا for server-side matching).
    const current = newPlateNumber;
    const next = getCleanPlate(current + key);
    if (next === current) return; // full half — the keyboard already shook it
    const isDigit = isDigitChar(key);
    const count = isDigit ? digitCount(next) : letterCount(next);
    const slotKey = isDigit ? `n${count - 1}` : `l${count - 1}`;
    typeOrderRef.current.push(isDigit ? 'n' : 'l');
    // Commit first: state is the source of truth, the flight is decoration.
    // applyPlateChange is the canonical draft path — it also syncs the
    // instant inside-vehicle echo on the same beat as the keystroke.
    applyPlateChange(next);
    if (!supportsFlight() || !sourceRect) return; // instant land (reduced motion, jsdom, no rect)
    const slotEl = slotRefs.current[slotKey];
    const ghost = slotEl ? acquireGhost(ghostRefs.current) : null;
    if (!slotEl || !ghost) return; // no slot / pool exhausted → instant land, never block a keypress
    const claim = ++claimRef.current;
    inFlightRef.current.set(slotKey, claim);
    setHiddenSlots((prev) => {
      const s = new Set(prev);
      s.add(slotKey);
      return s;
    });
    // Read layout once, then write — no thrash. Ghost font classes match the
    // slot's final font size, so scale(1) at the settle's end is the true
    // landing size; the flight runs oversized (FLIGHT_SCALE) and the settle
    // shrinks the ghost into the slot.
    const gw = ghost.offsetWidth;
    const gh = ghost.offsetHeight;
    const target = slotEl.getBoundingClientRect();
    const x1 = sourceRect.left + sourceRect.width / 2 - gw / 2;
    const y1 = sourceRect.top + sourceRect.height / 2 - gh / 2;
    const x2 = target.left + target.width / 2 - gw / 2;
    const y2 = target.top + target.height / 2 - gh / 2;
    const start = `translate3d(${x1}px,${y1}px,0) scale(${FLIGHT_SCALE})`;
    const end = `translate3d(${x2}px,${y2}px,0) scale(1)`;
    const settleStart = `translate3d(${x2}px,${y2}px,0) scale(${FLIGHT_SCALE})`;
    // Owner pick 2026-12-02 (options demo round A): fly at FULL slot size (the
    // old 60% start scale was "too small to enjoy"). Owner requests 2026-12-04
    // + 2026-12-05 + 2026-12-06: the whole flight now runs at FLIGHT_SCALE
    // (owner-set 4.5× flight size) and the settle shrinks it into the slot
    // instead of popping 1.08→1.
    // Continuous arc: the keyframes come from ghostFlight's sampled
    // key→slot path — the peak sits above the path midpoint and the speed
    // decays monotonically into the landing, never stalling mid-flight.
    const flightKfs = buildFlightKeyframes(x1, y1, x2, y2);
    applyGhostLook(ghost, isDigit ? formatArabicDigits(key) : key, isDigit);
    ghost.style.transform = start;
    ghost.style.visibility = 'visible';
    const flight = playTracked(ghost, flightKfs, { duration: FLIGHT_MS, easing: 'linear' });
    flight.onfinish = () => {
      activeAnimsRef.current.delete(flight);
      if (inFlightRef.current.get(slotKey) !== claim) {
        // slot was deleted (or retyped) mid-flight — drop the ghost
        releaseGhost(ghost);
        return;
      }
      inFlightRef.current.delete(slotKey);
      setHiddenSlots((prev) => {
        const s = new Set(prev);
        s.delete(slotKey);
        return s;
      });
      // Impact & swap: the real character renders underneath the ghost
      // (identical glyphs, same font) while the ghost plays the settle.
      const settle = playTracked(ghost, [{ transform: settleStart }, { transform: end }], { duration: SETTLE_MS, easing: 'ease-out' });
      settle.onfinish = () => {
        activeAnimsRef.current.delete(settle);
        releaseGhost(ghost);
      };
    };
  }, [newPlateNumber, applyPlateChange]);

  const handleDelete = useCallback(() => {
    const current = newPlateNumber;
    if (!current) return;
    // Most-recent-first across both halves. The canonical string is
    // letters+numbers (getCleanPlate reorders), so the typing order comes
    // from typeOrderRef; without it (restored plate), fall back to the
    // string's last character.
    let poppedType: 'n' | 'l';
    if (typeOrderRef.current.length) {
      poppedType = typeOrderRef.current.pop()!;
    } else {
      const last = current.slice(-1);
      poppedType = isDigitChar(last) ? 'n' : 'l';
    }
    const isDigit = poppedType === 'n';
    const count = isDigit ? digitCount(current) : letterCount(current);
    const slotKey = isDigit ? `n${count - 1}` : `l${count - 1}`;
    // Remove the LAST character of that type from the canonical string and
    // keep what was removed for the shrink ghost.
    let popped = '';
    let next = current;
    if (isDigit) {
      const digits = current.match(/[0-9\u0660-\u0669\u06F0-\u06F9]/g) || [];
      popped = digits[digits.length - 1] || '';
      const idx = popped ? current.lastIndexOf(popped) : -1;
      if (idx >= 0) next = current.slice(0, idx) + current.slice(idx + 1);
    } else {
      for (let i = current.length - 1; i >= 0; i--) {
        if (!isDigitChar(current[i])) {
          popped = current[i];
          next = current.slice(0, i) + current.slice(i + 1);
          break;
        }
      }
    }
    if (next === current) return; // nothing of that type actually removed
    applyPlateChange(next); // canonical path — the inside-car echo stays in sync on delete
    if (inFlightRef.current.has(slotKey)) {
      // character was still flying: kill the swap — the slot is already empty
      inFlightRef.current.delete(slotKey);
      setHiddenSlots((prev) => {
        const s = new Set(prev);
        s.delete(slotKey);
        return s;
      });
      return;
    }
    if (!supportsFlight()) return; // jsdom / reduced motion: React clears the char, no shrink
    const slotEl = slotRefs.current[slotKey];
    const ghost = slotEl ? acquireGhost(ghostRefs.current) : null;
    if (!slotEl || !ghost) return; // pool exhausted → instant clear
    // Delete shrink: a pool ghost renders the character at the slot and
    // scales to 0 while React clears the real one — same pixels, no flicker.
    const gw = ghost.offsetWidth;
    const gh = ghost.offsetHeight;
    const target = slotEl.getBoundingClientRect();
    const base = `translate3d(${target.left + target.width / 2 - gw / 2}px,${target.top + target.height / 2 - gh / 2}px,0)`;
    applyGhostLook(ghost, isDigit ? formatArabicDigits(popped) : popped, isDigit);
    ghost.style.transform = base;
    ghost.style.visibility = 'visible';
    const shrink = playTracked(ghost, [{ transform: `${base} scale(1)` }, { transform: `${base} scale(0)` }], { duration: SHRINK_MS, easing: 'ease-in' });
    shrink.onfinish = () => {
      activeAnimsRef.current.delete(shrink);
      releaseGhost(ghost);
    };
  }, [newPlateNumber, applyPlateChange]);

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
