import React, { memo, useCallback, useDeferredValue, useEffect, useMemo, useState, useRef } from 'react';
import { Delete, Loader2 } from 'lucide-react';
import { getCleanPlate, getRawPlate, getPlateParts, isPlateValid, formatArabicDigits } from '../../utils/plates';
import { Garage, Vehicle } from '../../types';
import { LicensePlateKeyboard } from './LicensePlateKeyboard';
import { notebookGetVehicleDoc } from '../../offline/localVehicleService';
import { CheckoutReceipt } from "./CheckoutReceipt";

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

/* ── Fly-to-plate physics (owner spec 2026-12-02) ─────────────────────────
 * Keys launch a ghost character from the key's center to the target slot's
 * center. GPU-only: ghosts animate transform ONLY (translate3d + scale),
 * never fontSize/width/height/top/left, 50% 50% origin, flat (no shadow or
 * blur). The pool is fixed — nothing is created or destroyed on taps, so a
 * burst of rapid taps costs zero garbage collection on 2017 Android.
 * State remains the single source of truth: the character is committed to
 * newPlateNumber at launch; the flight only hides the slot until impact. */
const FLIGHT_MS = 260; // owner pick 2026-12-02 (options round A): 200ms read as too fast to follow
const SETTLE_MS = 160; // the 4.5→1 landing shrink needs a longer beat than 1.5→1 did; ≤180ms physics cap
const SHRINK_MS = 100;
const SHAKE_MS = 150;
/* Owner request 2026-12-04: the ghost flies 50% BIGGER than the key/slot
 * glyph. Owner request 2026-12-05: 2X that flight size — scale(3) for the
 * whole flight. Owner request 2026-12-06: 50% bigger AGAIN — scale(4.5)
 * for the whole flight — and the settle shrinks it into the slot (4.5 → 1).
 * Only the flying ghost is oversized; the character committed to state and
 * the slot's real glyph stay at their normal size. The scale is CONSTANT for
 * the whole flight, so the ghost layer rasterizes ONCE and is then pure
 * compositor work — no per-frame re-raster on 2-3GB RAM Android (the layer
 * is ~180×216px at scale 4.5, trivial for a 2017 GPU). */
const FLIGHT_SCALE = 4.5;
const GHOST_POOL_SIZE = 6;
const NUM_SLOTS = 4;
const LET_SLOTS = 4; // letters half holds up to 4 — same cap the keypad always had (plates.ts getCleanPlate)
/* Owner pick 2026-12-02 (options demo "A + قوس متوسط", −34px): the ghost flies a
 * CONTINUOUS ARC — no apex keyframe, no hover (a single apex keyframe arrived
 * at the top with ~zero velocity: owner saw a "jump"). The straight key→slot
 * line is sampled into 13 points; each point is pushed up by a parabola
 * peaking FLIGHT_ARC_PX above the path midpoint, and horizontal progress
 * follows option A's own easing (sampled once below), so the flight keeps
 * A's exact fast-launch / soft-landing speed while the path curves. The
 * sampler is pure math at module load — per tap the only extra cost is a
 * 13-keyframe array where the old straight flight allocated a 2-keyframe one. */
const FLIGHT_ARC_SAMPLES = 12;
const FLIGHT_ARC_PX = -34; // negative = up; peak height above the straight line
const flightEaseProgress = (u: number): number => {
  // Solve x(s)=u, return y(s) for cubic-bezier(0.33, 1, 0.68, 1)
  // (the easing option A flew with): x1=0.33, x2=0.68, y1=y2=1.
  // Bisection, 24 iterations — exact to ~1e-7, runs 13 times once at module load.
  const x1 = 0.33, x2 = 0.68;
  let lo = 0, hi = 1, s = 0;
  for (let i = 0; i < 24; i++) {
    s = (lo + hi) / 2;
    const x = 3 * (1 - s) * (1 - s) * s * x1 + 3 * (1 - s) * s * s * x2 + s * s * s;
    if (x < u) lo = s; else hi = s;
  }
  return 3 * (1 - s) * (1 - s) * s + 3 * (1 - s) * s * s + s * s * s;
};
const FLIGHT_PROG: number[] = [];
for (let i = 0; i <= FLIGHT_ARC_SAMPLES; i++) FLIGHT_PROG.push(flightEaseProgress(i / FLIGHT_ARC_SAMPLES));
const GHOST_BASE =
  'fixed left-0 top-0 z-[70] pointer-events-none flex items-center justify-center invisible '
  + 'w-10 h-12 sm:w-14 sm:h-16 md:w-20 md:h-24 will-change-transform [backface-visibility:hidden]';
const NUM_CHAR_CLASSES = 'font-mono font-black tabular-nums text-2xl sm:text-4xl md:text-5xl lg:text-6xl';
const LET_CHAR_CLASSES = 'font-black text-2xl sm:text-4xl md:text-5xl lg:text-6xl';

const isDigitChar = (c: string) => /[0-9\u0660-\u0669\u06F0-\u06F9]/.test(c);
const digitCount = (s: string) => {
  let n = 0;
  for (const c of s) if (isDigitChar(c)) n++;
  return n;
};
// getCleanPlate output is letters+numbers only, so letters = length - digits.
const letterCount = (s: string) => s.length - digitCount(s);
// AUDIT (owner request 2026-12-02, low-RAM Android): the reduced-motion media
// Owner decision 2026-12-13: animations never follow the device's
// reduced-motion setting. The only gate left is Web Animations API support.
const supportsFlight = () =>
  typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.animate === 'function';

// Owner wind system (demo wind-flow, 2026-12-16): on a successful check-in
// the typed plate flutters DOWN into the garage — it falls into the physical
// yard and the digital list in one motion. The real plate state is already
// cleared (state stays truth); this is a self-contained fixed-position copy
// launched from the plate's exact rect, falling to the bottom of the screen
// while the notebook-true counter bumps. Transform/opacity only.
const PLATE_FLIGHT_MS = 950;
const plateFlightSlot = (ch: string, mono: boolean) =>
  '<div style="flex:1;height:100%;display:flex;align-items:center;justify-content:center;border-bottom:2px solid #e2e8f0">'
  + '<span style="font-weight:900;font-size:28px;line-height:1;color:#020617;'
  + (mono ? 'font-family:ui-monospace,monospace' : '') + '">' + ch + '</span></div>';
const buildFlyingPlateNode = (plate: string, origin: DOMRect): HTMLElement | null => {
  if (!supportsFlight()) return null;
  const parts = getPlateParts(plate);
  const nums = Array.from({ length: 4 }, (_, i) =>
    plateFlightSlot(parts.numbers[i] ? formatArabicDigits(parts.numbers[i]) : '', true)).join('');
  const lets = Array.from({ length: 4 }, (_, i) => plateFlightSlot(parts.letters[i] || '', false)).join('');
  const rivet = '<span style="width:10px;height:10px;border-radius:50%;background:linear-gradient(to top right,#94a3b8,#e2e8f0);border:1px solid rgba(15,23,42,.4)"></span>';
  const el = document.createElement('div');
  el.dataset.rqFlight = 'plate';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML =
    '<div style="width:100%;height:100%;background:#fff;border:3px solid #0f172a;border-radius:12px;overflow:hidden;display:flex;flex-direction:column">'
    + '<div style="background:#0057b7;height:26%;display:flex;align-items:center;justify-content:space-between;padding:0 12px;flex-shrink:0">' + rivet + rivet + '</div>'
    + '<div style="flex:1;display:flex;align-items:stretch;background:#fff">'
    + '<div style="flex:1;display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:4px 10px;align-items:center">' + nums + '</div>'
    + '<div style="width:2px;background:#cbd5e1;margin:8px 0;border-radius:2px"></div>'
    + '<div style="flex:1;display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:4px 10px;align-items:center">' + lets + '</div>'
    + '</div></div>';
  el.style.cssText =
    'position:fixed;top:' + origin.top + 'px;left:' + origin.left + 'px;'
    + 'width:' + origin.width + 'px;height:' + origin.height + 'px;'
    + 'z-index:80;pointer-events:none;transform-origin:50% 50%;';
  return el;
};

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
  // AUDIT (owner request 2026-12-02): every Web Animation created by the fly
  // physics is tracked here so a mid-flight unmount (garage switch, logout)
  // cancels them deterministically. Without the teardown below, finished
  // animations keep ticking on detached ghosts for ~300ms and their onfinish
  // closures touch state after the component is gone.
  const activeAnimsRef = useRef<Set<Animation>>(new Set());
  const flightElsRef = useRef<Set<HTMLElement>>(new Set());
  // .finished guard: cancel() on unmount rejects the animation's finished
  // promise with the expected AbortError — silenced here, not per-call-site.
  const playTracked = useCallback((ghost: HTMLDivElement, keyframes: Keyframe[], options: KeyframeAnimationOptions): Animation => {
    const anim = ghost.animate(keyframes, options);
    activeAnimsRef.current.add(anim);
    anim.finished.catch(() => {});
    return anim;
  }, []);

  const releaseGhost = (ghost: HTMLDivElement) => {
    ghost.style.visibility = '';
    ghost.style.transform = 'translate3d(-9999px,-9999px,0)';
    ghost.textContent = '';
    delete ghost.dataset.busy;
  };
  const acquireGhost = () => {
    for (const g of ghostRefs.current) {
      if (g && !g.dataset.busy) {
        g.dataset.busy = '1';
        return g;
      }
    }
    return null; // pool exhausted → caller lands the character instantly
  };

  // READS (PR2, 2026-11-23): the inside-car check is now a server lookup
  // instead of the always-on vehicles stream. The vehicle doc ID IS the
  // normalized plate (see localVehicleService.getVehicleDocOnce), so each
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

  // Owner decision (demo rounds 1-2): when the typed plate turns out to be a
  // car already inside, the plate display does not sit grayed out — it
  // bounces once, squashes flat VERTICALLY (top and bottom edges meeting in
  // the middle, ~1s total) and gets out of the receipt's way. When the
  // receipt closes it expands back the same way. transform/opacity only,
  // same GPU contract as the ghost system; without WAAPI (jsdom, old
  // browsers) it hides/shows instantly — state stays the only truth.
  const [plateSquashed, setPlateSquashed] = useState(false);
  const plateCardRef = useRef<HTMLDivElement | null>(null);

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

  // Launch the already-committed plate on its wind fall (owner wind system).
  // The copy is fully self-contained (inline styles) — no Tailwind in
  // runtime-built nodes. Tracked for deterministic teardown like every
  // animation on this card.
  const launchPlateFlight = useCallback((plate: string, origin: DOMRect) => {
    const el = buildFlyingPlateNode(plate, origin);
    if (!el) return;
    flightElsRef.current.add(el);
    document.body.appendChild(el);
    const drop = window.innerHeight - origin.top;
    const anim = el.animate(
      [
        { transform: 'translateY(0) rotate(0deg) scale(1)', opacity: 1 },
        { transform: 'translateY(18%) rotate(4deg) scale(0.96)', opacity: 1, offset: 0.22 },
        { transform: 'translateY(' + Math.round(drop * 0.55) + 'px) rotate(-5deg) scale(0.86)', opacity: 0.85, offset: 0.55 },
        { transform: 'translateY(' + Math.round(drop * 0.9) + 'px) rotate(4deg) scale(0.74)', opacity: 0.4, offset: 0.85 },
        { transform: 'translateY(' + (drop + 60) + 'px) rotate(-3deg) scale(0.68)', opacity: 0 }
      ],
      { duration: PLATE_FLIGHT_MS, easing: 'ease-in', fill: 'forwards' }
    );
    activeAnimsRef.current.add(anim);
    anim.onfinish = () => {
      activeAnimsRef.current.delete(anim);
      el.remove();
      flightElsRef.current.delete(el);
    };
  }, []);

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
    const plateOrigin = plateCardRef.current?.getBoundingClientRect() ?? null;
    setNewPlateNumber('');
    typeOrderRef.current = [];
    inFlightRef.current.clear(); // ghosts still flying land onto empty slots and drop
    setHiddenSlots(new Set());
    const restorePlate = await handleCheckIn(type, submittedPlate);
    isSubmittingRef.current = false;
    if (restorePlate) {
      applyPlateChange(restorePlate);
    } else if (submittedPlate && plateOrigin) {
      launchPlateFlight(submittedPlate, plateOrigin);
    }
  };

  const handleGuardedCheckOut = (vehicle: Vehicle) => {
    if (isDebouncing || isLoading) return;
    setIsDebouncing(true);
    setTimeout(() => setIsDebouncing(false), 300);
    closeKeyboard();
    setNewPlateNumber('');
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

  // AUDIT (owner request 2026-12-02): deterministic teardown. Unmounting while
  // a ghost is mid-flight cancels every tracked animation immediately — no
  // onfinish closure ever runs against detached DOM or dead state. Claims are
  // dropped with it, so nothing can un-hide a slot after the card is gone.
  useEffect(() => {
    const anims = activeAnimsRef.current;
    const flightEls = flightElsRef.current;
    for (const el of flightEls) el.remove();
    flightEls.clear();
    const claims = inFlightRef.current;
    return () => {
      for (const a of anims) {
        try { a.cancel(); } catch { /* animation already gone (test stubs) */ }
      }
      anims.clear();
      claims.clear();
    };
  }, []);

  // The already-inside squash (owner demo rounds 1-2): bounce once, then
  // the top and bottom edges meet in the middle (~1s) and the plate display
  // stands down while the checkout receipt owns the card. Receipt closed →
  // it expands back. plateSquashedRef keeps the effect idempotent across
  // re-renders; jsdom (no WAAPI) gets the instant honest hide/show.
  const plateSquashedRef = useRef(false);
  useEffect(() => {
    const card = plateCardRef.current;
    if (insideVehicleForPlate) {
      if (plateSquashedRef.current) return;
      if (!card || !supportsFlight()) {
        plateSquashedRef.current = true;
        setPlateSquashed(true);
        return;
      }
      const bounce = card.animate(
        [
          { transform: 'scaleY(1)' },
          { transform: 'scaleY(1.06)' },
          { transform: 'scaleY(0.95)' },
          { transform: 'scaleY(1)' }
        ],
        { duration: 320, easing: 'ease-in-out' }
      );
      activeAnimsRef.current.add(bounce);
      bounce.onfinish = () => {
        activeAnimsRef.current.delete(bounce);
        const squash = card.animate(
          [{ transform: 'scaleY(1)' }, { transform: 'scaleY(0.004)' }],
          { duration: 680, easing: 'cubic-bezier(.55,0,.85,.45)', fill: 'forwards' }
        );
        activeAnimsRef.current.add(squash);
        squash.onfinish = () => {
          activeAnimsRef.current.delete(squash);
          plateSquashedRef.current = true;
          setPlateSquashed(true);
        };
      };
      return;
    }
    if (!plateSquashedRef.current) return;
    plateSquashedRef.current = false;
    setPlateSquashed(false);
    if (card && supportsFlight()) {
      const expand = card.animate(
        [{ transform: 'scaleY(0.004)' }, { transform: 'scaleY(1)' }],
        { duration: 400, easing: 'cubic-bezier(.2,.8,.3,1.1)', fill: 'forwards' }
      );
      activeAnimsRef.current.add(expand);
      expand.onfinish = () => {
        activeAnimsRef.current.delete(expand);
        try { expand.cancel(); } catch { /* fill released */ }
      };
    }
  }, [insideVehicleForPlate]);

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
    const ghost = slotEl ? acquireGhost() : null;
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
    // Continuous arc: 13 sampled points of the curved path. Horizontal
    // progress = FLIGHT_PROG (option A's easing), vertical = parabola over
    // that progress — the peak sits above the path midpoint and the speed
    // decays monotonically into the landing, never stalling mid-flight.
    const flightKfs: Keyframe[] = [];
    for (let i = 0; i <= FLIGHT_ARC_SAMPLES; i++) {
      const p = FLIGHT_PROG[i];
      const x = x1 + (x2 - x1) * p;
      const y = y1 + (y2 - y1) * p + FLIGHT_ARC_PX * 4 * p * (1 - p);
      const kf: Keyframe = { transform: `translate3d(${x}px,${y}px,0) scale(${FLIGHT_SCALE})`, easing: 'linear' };
      if (i > 0 && i < FLIGHT_ARC_SAMPLES) kf.offset = i / FLIGHT_ARC_SAMPLES;
      flightKfs.push(kf);
    }
    ghost.textContent = isDigit ? formatArabicDigits(key) : key;
    ghost.className = `${GHOST_BASE} ${isDigit ? NUM_CHAR_CLASSES : LET_CHAR_CLASSES} text-slate-950`;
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
    const ghost = slotEl ? acquireGhost() : null;
    if (!slotEl || !ghost) return; // pool exhausted → instant clear
    // Delete shrink: a pool ghost renders the character at the slot and
    // scales to 0 while React clears the real one — same pixels, no flicker.
    const gw = ghost.offsetWidth;
    const gh = ghost.offsetHeight;
    const target = slotEl.getBoundingClientRect();
    const base = `translate3d(${target.left + target.width / 2 - gw / 2}px,${target.top + target.height / 2 - gh / 2}px,0)`;
    ghost.textContent = isDigit ? formatArabicDigits(popped) : popped;
    ghost.className = `${GHOST_BASE} ${isDigit ? NUM_CHAR_CLASSES : LET_CHAR_CLASSES} text-slate-950`;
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
      className={`bg-[#faf9f6] dark:bg-slate-900 rounded-[2rem] border relative shrink-0 p-4 md:p-8 max-w-md md:max-w-2xl lg:max-w-3xl xl:max-w-4xl mx-auto w-full elev-panel ${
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
                  handleDelete();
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

              <div ref={plateCardRef} style={{ visibility: plateSquashed ? 'hidden' : undefined }} className={`absolute inset-0 w-full h-full bg-white rounded-xl overflow-hidden flex flex-col z-10 ${
                isInputFocused ? 'border-[3px] ring-2 ring-blue-500/20' : 'border-2 md:border-[3px]'
              } ${isPlateValidMemo ? 'border-amber-600' : 'border-slate-900'}`} dir="ltr" role="textbox" aria-label="رقم لوحة السيارة" aria-describedby="registration-plate-input-description">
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

                {/* Plate Content — isolated slots (owner spec 2026-12-02).
                    Numbers: 4 slots filled left→right (visual left half).
                    Letters: 4 slots, DOM order = visual right→left via dir=rtl,
                    so the first typed letter lands in the rightmost slot —
                    Arabic reading order — and letters never connect cursively. */}
                <div className="flex-1 flex items-stretch justify-between bg-[#ffffff] overflow-hidden">
                  {/* Numbers Section (Left) */}
                  <div ref={numHalfRef} className="flex-1 h-full min-w-0 grid grid-cols-4 gap-1 px-2 sm:px-3 items-center">
                    {Array.from({ length: NUM_SLOTS }, (_, i) => {
                      const slotKey = `n${i}`;
                      const ch = !hiddenSlots.has(slotKey) && plateParts.numbers[i]
                        ? formatArabicDigits(plateParts.numbers[i]) : '';
                      return (
                        <div
                          key={slotKey}
                          data-slot={slotKey}
                          ref={(el) => { slotRefs.current[slotKey] = el; }}
                          className="h-3/4 min-h-0 flex items-center justify-center border-b-2 border-slate-200 dark:border-slate-700"
                        >
                          {ch ? <span className={`inline-block select-none text-slate-950 ${NUM_CHAR_CLASSES}`}>{ch}</span> : null}
                        </div>
                      );
                    })}
                  </div>

                  {/* Vertical Divider */}
                  <div className="w-[2px] md:w-[3px] h-[70%] bg-slate-300 rounded-full self-center shrink-0" />

                  {/* Letters Section (Right) */}
                  <div ref={letHalfRef} dir="rtl" className="flex-1 h-full min-w-0 grid grid-cols-4 gap-1 px-2 sm:px-3 items-center">
                    {Array.from({ length: LET_SLOTS }, (_, i) => {
                      const slotKey = `l${i}`;
                      const ch = !hiddenSlots.has(slotKey) ? plateParts.letters[i] || '' : '';
                      return (
                        <div
                          key={slotKey}
                          data-slot={slotKey}
                          ref={(el) => { slotRefs.current[slotKey] = el; }}
                          className="h-3/4 min-h-0 flex items-center justify-center border-b-2 border-slate-200 dark:border-slate-700"
                        >
                          {ch ? <span className={`inline-block select-none text-slate-950 ${LET_CHAR_CLASSES}`}>{ch}</span> : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
 
                {/* Fixed Cursor Line */}
                {isInputFocused && (
                  <div className="absolute bottom-1.5 md:bottom-3 left-1/2 -translate-x-1/2 w-12 md:w-20 h-1 md:h-1.5 bg-blue-600 rounded-full" />
                )}
              </div>
            </div>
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
                    <div className="flex gap-4 mt-1">
                      {(showBoth || showOnlyHourly) && (
                        <button 
                          disabled={!isPlateValidMemo || isLoading || isDebouncing}
                          onClick={() => handleGuardedCheckIn('hourly')}
                          className={`tactile-press touch-manipulation ${showOnlyHourly ? 'w-full' : 'flex-1'} py-4 md:py-8 rounded-2xl md:rounded-[2rem] flex flex-col items-center justify-center gap-1 md:gap-2 focus-visible:ring-2 focus-visible:ring-amber-500 ${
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
                          className={`tactile-press touch-manipulation ${showOnlyOvernight ? 'w-full' : 'flex-1'} py-4 md:py-8 rounded-2xl md:rounded-[2rem] flex flex-col items-center justify-center gap-1 md:gap-2 focus-visible:ring-2 focus-visible:ring-amber-500 ${
                            isPlateValidMemo && !isLoading && !isDebouncing
                              ? 'bg-amber-600 dark:bg-amber-600 border-2 md:border-3 border-amber-700 dark:border-amber-500 text-white font-black '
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
