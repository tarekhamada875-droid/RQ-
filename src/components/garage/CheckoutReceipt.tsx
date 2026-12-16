import { memo, useRef, useState, useEffect, type PointerEvent as ReactPointerEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { safeDate, formatEntryTimeParts, AR_DAY } from '../../utils/dates';
import { calculateCost } from '../../utils/cost';
import { VEHICLE_COST_GRACE_WINDOW_MS } from '../../utils/limits';
import { formatArabicDigits } from '../../utils/plates';
import { launchPlateFlight } from './plateFlight';
import { soundManager } from '../../utils/sounds';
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
   *  where the typing finger just was, so a reflex tap lands on the paper.
   *  For this long after mount the paper swallows taps (visually muted
   *  while doing so). 0 disables it (tests). */
  coolDownMs?: number;
}

export const CHECKOUT_PAPER_ARIA = '\u062a\u0623\u0643\u064a\u062f \u0627\u0644\u062e\u0631\u0648\u062c';
export const DELETE_KNOB_ARIA = '\u0627\u0633\u062d\u0628 \u0644\u0625\u062a\u0645\u0627\u0645 \u0627\u0644\u062d\u0630\u0641';
export const ARM_HINT_LABEL = '\u0627\u0636\u063a\u0637 \u062a\u0627\u0646\u064a \u0641\u064a \u0623\u064a \u0645\u0643\u0627\u0646 \u0644\u0644\u062a\u0623\u0643\u064a\u062f';

const DEFAULT_TAP_COOL_DOWN_MS = 700;

// Owner-approved design (design-lab checkout-v9, 2026-12-14): the paper IS
// the checkout button — tap once to arm (hazard yellow + sonar rings), tap
// again to confirm. 4s without confirming reverts with a shake.
const ARM_REVERT_MS = 4000;
// Delete is a full-width red slide under the paper: drag past 60% and LIFT
// the finger — the slide finishes on its own. Lifting earlier snaps back.
const DELETE_COMPLETE_AT = 0.6;
const DELETE_SNAP_DENY_AT = 0.3;
// The payoff beat: knob glides out and the fill floods before onDelete fires.
const DELETE_SETTLE_MS = 380;

const buzzDelete = () => {
  try {
    navigator.vibrate?.([40, 60, 40]);
  } catch {
    /* haptics unsupported */
  }
};

/**
 * CheckoutReceipt — the in-place checkout ticket.
 *
 * Owner-approved redesign (design-lab checkout-v9, played and picked live):
 * the paper itself is the tap target (checkout), and deletion is a gesture —
 * a red slide under the paper with a single trash-icon knob. The two actions
 * are mutually exclusive: arming the paper folds the slide away; grabbing
 * the knob cancels the arm. Inside the 0-price grace window the paper is
 * inert (no checkout at all) and the slide stands alone as the exit.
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

  const computedCost = calculateCost(vehicle, garage, now);
  // Owner report 2026-12-05: a 0 price must never offer a checkout — inside
  // the grace window the only correct exit is the delete-as-if-never-existed
  // slide. Subscribers are excluded (their price panel is not a 0 price).
  const isFreeGraceExit = !vehicle.isSubscriber && diffMs < VEHICLE_COST_GRACE_WINDOW_MS;

  // Owner wind system (owner choreography spec, 2026-12-16): confirming the
  // checkout does not slam a stamp and does not fly the paper — only the
  // car's plate flutters up (see launchCheckoutPlateFlight below). The
  // confirm fires on the same beat as the second tap — state stays truth.
  const [flying, setFlying] = useState(false);
  const [cooling, setCooling] = useState(coolDownMs > 0);
  const [armed, setArmed] = useState(false);
  const [shaking, setShaking] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragProgress, setDragProgress] = useState(0);
  const [knobX, setKnobX] = useState(0);
  const [deleting, setDeleting] = useState(false);

  const armTimerRef = useRef<NodeJS.Timeout | null>(null);
  const shakeTimerRef = useRef<NodeJS.Timeout | null>(null);
  const deleteTimerRef = useRef<NodeJS.Timeout | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const paperRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const dragStartXRef = useRef(0);

  useEffect(() => {
    if (coolDownMs <= 0) return;
    const t = setTimeout(() => setCooling(false), coolDownMs);
    return () => clearTimeout(t);
  }, [coolDownMs]);

  useEffect(() => () => {
    if (armTimerRef.current) clearTimeout(armTimerRef.current);
    if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current);
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
  }, []);

  // One action at a time: arming the paper folds the delete slide away;
  // grabbing the knob cancels the arm (owner rule, design-lab v5+).
  const disarm = (withShake: boolean) => {
    if (armTimerRef.current) clearTimeout(armTimerRef.current);
    armTimerRef.current = null;
    setArmed(false);
    if (withShake) {
      setShaking(true);
      shakeTimerRef.current = setTimeout(() => setShaking(false), 450);
    }
  };

  // Owner wind system, owner choreography spec (2026-12-16): on confirmation
  // the receipt and the delete bar stay completely still — only the car's
  // PLATE flutters up off the screen (the car is outside now). The plate is
  // rebuilt by the shared plateFlight engine from the vehicle's plate text
  // (the receipt itself never shows a plate) and launches from the paper's
  // own spot as a self-contained fixed-position copy. The confirm fires on
  // the same beat as the second tap — the flight is pure decoration.
  const launchCheckoutPlateFlight = () => {
    const paper = paperRef.current;
    if (!paper || !vehicle.plateNumber) return;
    const rect = paper.getBoundingClientRect();
    if (rect.width <= 0) return;
    const width = Math.min(Math.round(rect.width * 0.86), 340);
    const height = Math.round(width * 0.34);
    launchPlateFlight({
      plate: vehicle.plateNumber,
      origin: {
        top: Math.round(rect.top + rect.height * 0.14),
        left: Math.round(rect.left + (rect.width - width) / 2),
        width,
        height
      },
      direction: 'up'
    });
  };

  const handlePaperTap = () => {
    if (cooling || isLoading || flying || shaking) return;
    // Grace rule (owner report 2026-12-05): a 0 price must never offer a
    // checkout — inside the grace window the only exit is the slide.
    if (isFreeGraceExit) return;
    if (!armed) {
      setArmed(true);
      armTimerRef.current = setTimeout(() => disarm(true), ARM_REVERT_MS);
    } else {
      disarm(false);
      launchCheckoutPlateFlight();
      setFlying(true);
      onConfirm(vehicle);
    }
  };

  const maxDrag = () => {
    const track = trackRef.current;
    const knob = knobRef.current;
    if (!track || !knob) return 1;
    return Math.max(1, track.clientWidth - 12 - knob.offsetWidth);
  };

  const onKnobDown = (e: ReactPointerEvent) => {
    if (deleting || isLoading || flying || !canDelete) return;
    e.preventDefault();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* pointer capture unsupported */
    }
    dragStartXRef.current = e.clientX;
    setDragging(true);
    if (armed) disarm(false);
  };

  const onKnobMove = (e: ReactPointerEvent) => {
    if (!dragging || deleting) return;
    // RTL: the knob travels left; any rightward pull clamps at zero.
    const dx = Math.min(0, e.clientX - dragStartXRef.current);
    setKnobX(dx);
    setDragProgress(Math.min(1, Math.abs(dx) / maxDrag()));
  };

  const settleDelete = () => {
    setDeleting(true);
    setKnobX(-(trackRef.current?.clientWidth ?? 320));
    setDragProgress(1);
    buzzDelete();
    deleteTimerRef.current = setTimeout(() => onDelete(vehicle), DELETE_SETTLE_MS);
  };

  const onKnobUp = () => {
    if (!dragging || deleting) return;
    setDragging(false);
    if (dragProgress >= DELETE_COMPLETE_AT) {
      settleDelete();
    } else {
      // Rubber-band snap back; a serious attempt gets a spoken hint.
      setKnobX(0);
      setDragProgress(0);
      if (dragProgress > DELETE_SNAP_DENY_AT) {
        soundManager.play('error');
      }
    }
  };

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
      className={`self-contained mt-2 checkout-receipt-in w-full flex flex-col gap-2.5 select-none relative`}
    >
      <div className={`relative w-full${armed ? ' receipt-armed-stage' : ''}`}>
        {/* THE paper — it IS the checkout button now. Tap once: armed
            (hazard yellow + sonar rings). Tap again: confirmed. */}
        <div
          role={isFreeGraceExit ? undefined : 'button'}
          aria-label={isFreeGraceExit ? undefined : CHECKOUT_PAPER_ARIA}
          aria-pressed={armed && !isFreeGraceExit ? true : undefined}
          aria-disabled={cooling || isLoading || undefined}
          onClick={handlePaperTap}
          onContextMenu={(e) => e.preventDefault()}
          ref={paperRef}
          className={`receipt-paper touch-manipulation relative flex-1 min-w-0 rounded-2xl border-2 border-slate-900 bg-[#faf9f6] px-4 pt-5 pb-4 flex flex-col gap-4 justify-center overflow-hidden${armed ? ' receipt-paper-armed' : ''}${shaking ? ' receipt-shake' : ''}${cooling ? ' receipt-guard' : ''}`}
        >
          {armed && (
            <>
              <span className="receipt-tape receipt-tape-top" aria-hidden="true" />
              <span className="receipt-tape receipt-tape-bottom" aria-hidden="true" />
            </>
          )}

          {/* Receipt header — owner meta pick ٤ (2026-12-05): the arrival time
              as a tiny cash-receipt header line above the price. */}
          <div className="flex justify-center items-center text-[10.5px] text-slate-400 font-black tracking-wide border-b border-dashed border-slate-200 pb-1.5 tabular-nums">
            <span>{'دخول'}</span>
            <span className="px-1.5 opacity-60">{'·'}</span>
            <span>{parts.isToday ? 'اليوم' : parts.sub}</span>
            <span className="px-1.5 opacity-60">{'·'}</span>
            <span>{parts.main}</span>
          </div>

          {/* THE price — huge, centered, currency to its left, sun-readable.
              It is the only thing that scales when the paper arms. */}
          {vehicle.isSubscriber ? (
            <div className="flex flex-col items-center leading-none">
              <span className="text-4xl font-black text-amber-600">
                {'مشترك شهري'}
              </span>
              <span className="text-xs font-bold text-slate-400 mt-2">
                {'مفيش رسوم خروج'}
              </span>
            </div>
          ) : (
            <div className="flex flex-col items-center leading-none">
              <div className="flex items-baseline justify-center gap-2.5">
                <p className={`receipt-price text-[clamp(104px,32vw,140px)] font-black text-slate-900 font-mono tabular-nums leading-none text-center tracking-[-2px]${armed ? ' receipt-price-armed' : ''}`}>
                  {formatArabicDigits(computedCost)}
                </p>
                <span className="text-[28px] font-black text-slate-500">
                  {'ج.م'}
                </span>
              </div>
            </div>
          )}

          {/* Duration pill stands alone, centered — owner meta pick ٤ (2026-12-05). */}
          <div className="flex justify-center">
            <span className={`inline-flex items-center rounded-full px-4 py-2 text-[17px] font-black tabular-nums shadow-sm${armed ? ' receipt-durpill-armed' : ' bg-amber-600 text-white'}`}>
              {duration}
            </span>
          </div>

          {isFreeGraceExit && (
            <div className="text-center text-[11px] font-bold text-slate-500 bg-white border border-dashed border-slate-200 rounded-xl px-2.5 py-2">
              {'لسه جوه مهلة الصفر — الخروج ببلاش، فالورقة مش زرار. الحذف من الشريط الأحمر اللي تحت'}
            </div>
          )}

          {armed && (
            <div className="receipt-armhint" aria-hidden="true">
              <span>{ARM_HINT_LABEL}</span>
            </div>
          )}
        </div>

        {/* The plate flying away IS the confirmation (owner wind system).
            Screen readers still get the spoken fact. */}
        {flying && <span className="sr-only" role="status">{'تم الخروج'}</span>}
      </div>

      {/* Delete slide — icon-only (owner rule: users are not readers). The
          bar fills solid dark red while dragging; lifting past 60% finishes
          it; lifting earlier snaps back. Folds away while the paper is armed. */}
      <div
        ref={trackRef}
        className={`receipt-dtrack touch-none select-none${armed ? ' receipt-dtrack-gone' : ''}${!canDelete ? ' opacity-50 pointer-events-none' : ''}`}
      >
        <div
          className="receipt-dfill"
          style={{ transform: `scaleX(${dragProgress})`, transition: dragging ? 'none' : 'transform 300ms' }}
          aria-hidden="true"
        />
        <div className={`receipt-dhint${dragging ? ' receipt-dhint-dim' : ''}`} aria-hidden="true">
          <span className="receipt-darrows">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M15 6l-6 6 6 6" /></svg>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M15 6l-6 6 6 6" /></svg>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"><path d="M15 6l-6 6 6 6" /></svg>
          </span>
        </div>
        <div
          ref={knobRef}
          role="button"
          aria-label={DELETE_KNOB_ARIA}
          aria-disabled={isLoading || !canDelete || undefined}
          onPointerDown={onKnobDown}
          onPointerMove={onKnobMove}
          onPointerUp={onKnobUp}
          onPointerCancel={onKnobUp}
          onContextMenu={(e) => e.preventDefault()}
          className={`receipt-dknob${!dragging && !deleting ? ' receipt-dknob-idle' : ''}`}
          style={{
            transform: `translateX(${knobX}px)`,
            opacity: deleting ? 0 : 1,
            transition: deleting
              ? 'transform 300ms ease-in, opacity 300ms'
              : dragging
                ? 'none'
                : 'transform 450ms cubic-bezier(0.2, 1.6, 0.4, 1)',
          }}
        >
          {isLoading && loadingType === 'delete' ? (
            <Spinner className="!text-white" />
          ) : (
            <Trash2 className="w-7 h-7" strokeWidth={2.4} />
          )}
        </div>
      </div>
    </div>
  );
});

CheckoutReceipt.displayName = 'CheckoutReceipt';
