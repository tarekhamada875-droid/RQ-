import { useCallback, useEffect, useRef, useState } from 'react';
import { getCleanPlate, formatArabicDigits } from '../../utils/plates';
import { launchPlateFlight, sweepAllPlateFlights, supportsPlateFlight as supportsFlight, PLATE_FLIGHT_MS } from './plateFlight';
import { FLIGHT_MS, SETTLE_MS, SHRINK_MS, SHAKE_MS, FLIGHT_SCALE, isDigitChar, digitCount, letterCount, buildFlightKeyframes, applyGhostLook, releaseGhost, acquireGhost } from './ghostFlight';

interface UsePlateAnimationsArgs {
  newPlateNumber: string;
  applyPlateChange: (next: string) => void;
}

/** Owns every plate animation concern for RegistrationCard: the fly-to-plate
 *  ghost flights, the delete shrink, the half shake, and the check-in
 *  wind-fall. The component keeps only draft state and layout; this hook
 *  exposes the refs the PlateDisplay/ghost-pool need and the handlers the
 *  keyboard and action buttons call. Behavior is unchanged — this is a
 *  pure extraction. */
export function usePlateAnimations({ newPlateNumber, applyPlateChange }: UsePlateAnimationsArgs) {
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

  // Launch the already-committed plate on its wind fall (owner wind system,
  // owner choreography spec 2026-12-16): the plate falls from the input INTO
  // the counter card and vanishes on landing. The counter itself is NOT
  // coupled to the fall anymore (owner decision 2026-12-17: the count must
  // be instant), so the fall is pure decoration and can never delay or
  // corrupt the number.
  //
  // Safety net for the DECORATION only: a failsafe sweep at fall-end + 300ms
  // guarantees the copy leaves the screen even if the landing event never
  // arrives, and a check-in that fails before the two measure frames
  // cancels the scheduled fall.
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

  const cancelWindFall = useCallback(() => {
    const pending = windFallPendingRef.current;
    if (pending && !pending.launched) {
      pending.cancelled = true;
      for (const id of pending.rafIds) cancelAnimationFrame(id);
    }
    windFallPendingRef.current = null;
    windFallHandleRef.current?.sweep();
    windFallHandleRef.current = null;
  }, []);

  // Reset per-action animation state (draft submit / checkout / delete).
  const resetPlateAnimation = useCallback(() => {
    typeOrderRef.current = [];
    inFlightRef.current.clear(); // ghosts still flying land onto empty slots and drop
    setHiddenSlots(new Set());
  }, []);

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
  }, [newPlateNumber, applyPlateChange, playTracked]);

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
  }, [newPlateNumber, applyPlateChange, playTracked]);

  return {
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
  };
}
