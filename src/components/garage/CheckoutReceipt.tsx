import { memo, useRef, useState, useEffect, type PointerEvent as ReactPointerEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import { safeDate, formatEntryTimeParts, AR_DAY } from '../../utils/dates';
import { calculateCost } from '../../utils/cost';
import { VEHICLE_COST_GRACE_WINDOW_MS } from '../../../shared/domain/limits';
import { formatArabicDigits } from '../../utils/plates';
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

const DEFAULT_TAP_COOL_DOWN_MS = 700;

// Owner-approved design (simplified 2026-12-17): the paper IS the checkout
// button — tap once to arm (the whole paper turns yellow: the color IS the
// instruction, no hint line), tap again to confirm. 4s without confirming
// reverts silently. No rings, no tape, no shake — the plate is the only
// actor in the garage (owner rule).
const ARM_REVERT_MS = 4000;
const DELETE_COMPLETE_AT = 0.97;
const DELETE_SNAP_DENY_AT = 0.3;
// Drag-to-shred (owner demo): while the delete knob is dragged, the paper is
// swapped for vertical clipped strips whose transform/opacity are pure
// functions of dragProgress — dragging back unshreds exactly. Releasing past
// the end plays the final fall beat before onDelete fires.
const SHRED_STRIPS = 14;
const SHRED_SETTLE_MS = 250;
const PAPER_BASE_CLASS = 'receipt-paper touch-manipulation relative flex-1 min-w-0 rounded-2xl border-2 border-slate-900 bg-[#faf9f6] px-4 pt-5 pb-4 flex flex-col gap-4 justify-center overflow-hidden';

const buzzDelete = () => {
  try {
    navigator.vibrate?.([40, 60, 40]);
  } catch {
    /* haptics unsupported */
  }
};

interface PaperContentProps {
  vehicle: Vehicle;
  computedCost: number;
  duration: string;
  parts: ReturnType<typeof formatEntryTimeParts>;
}

// The paper's visual content, shared by the interactive paper and by the
// clipped strips rendered while drag-shredding.
const PaperContent = memo(function PaperContent({ vehicle, computedCost, duration, parts }: PaperContentProps) {
  return (
    <>
      {/* Entry strip — owner design 5 (2026-12-19): the entry day/time is
          the most visible line on the receipt — dark ink bar, big white
          bold text, full width. */}
      <div className="receipt-entrystrip" aria-hidden="true">
        <span className="receipt-entrystrip-label">{'من '}</span>
        <span>{parts.isToday ? 'اليوم' : parts.sub}</span>
        <span className="receipt-entrystrip-dot">{' · '}</span>
        <span>{parts.main}</span>
      </div>

      {/* THE price — huge, centered, currency to its left, sun-readable.
          It never scales — the paper only changes color when armed. */}
      {vehicle.isSubscriber ? (
        <div className="flex flex-col items-center leading-none">
          <span className="text-4xl font-black text-amber-600">
            {'مشترك شهري'}
          </span>
        </div>
      ) : (
        <div className="flex flex-col items-center leading-none">
          <div className="flex items-baseline justify-center gap-2.5">
            <p className="receipt-price text-[clamp(104px,32vw,140px)] font-black text-slate-900 font-mono tabular-nums leading-none text-center tracking-[-2px]">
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
        <span className="inline-flex items-center rounded-full px-4 py-2 text-[17px] font-black tabular-nums shadow-sm bg-amber-600 text-white">
          {duration}
        </span>
      </div>
    </>
  );
});

/**
 * CheckoutReceipt — the in-place checkout ticket.
 *
 * Owner-approved redesign: the paper itself is the tap target (checkout),
 * and deletion is a gesture — a red slide under the paper with a single
 * trash-icon knob. Dragging the knob shreds the paper into vertical strips
 * progressively; dragging back unshreds it, and releasing early snaps it
 * back whole. The two actions are mutually exclusive: arming the paper
 * folds the slide away; grabbing the knob cancels the arm. Inside the
 * 0-price grace window there is NO paper at all — the slide stands alone
 * as the exit (owner decision 2026-12-17).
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

  const [confirmed, setConfirmed] = useState(false);
  const [cooling, setCooling] = useState(coolDownMs > 0);
  const [armed, setArmed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragProgress, setDragProgress] = useState(0);
  const [knobX, setKnobX] = useState(0);
  const [deleting, setDeleting] = useState(false);

  // While the delete knob is dragged (or the delete is settling), the paper
  // is shown as shred strips instead of the intact paper.
  const shredding = dragProgress > 0 || deleting;

  const armTimerRef = useRef<NodeJS.Timeout | null>(null);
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
    if (deleteTimerRef.current) clearTimeout(deleteTimerRef.current);
  }, []);

  // One action at a time: arming the paper folds the delete slide away;
  // grabbing the knob cancels the arm (owner rule, design-lab v5+).
  const disarm = () => {
    if (armTimerRef.current) clearTimeout(armTimerRef.current);
    armTimerRef.current = null;
    setArmed(false);
  };

  const handlePaperTap = () => {
    if (cooling || isLoading || confirmed) return;
    // Grace rule (owner report 2026-12-05): a 0 price must never offer a
    // checkout — inside the grace window the only exit is the slide.
    if (isFreeGraceExit) return;
    if (!armed) {
      setArmed(true);
      armTimerRef.current = setTimeout(() => disarm(), ARM_REVERT_MS);
    } else {
      disarm();
      setConfirmed(true);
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
    if (deleting || isLoading || confirmed || !canDelete) return;
    e.preventDefault();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* pointer capture unsupported */
    }
    dragStartXRef.current = e.clientX;
    setDragging(true);
    if (armed) disarm();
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
    setDragProgress(1);
    buzzDelete();
    deleteTimerRef.current = setTimeout(() => onDelete(vehicle), SHRED_SETTLE_MS);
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

  if (isFreeGraceExit) {
    return (
      <div className="self-contained mt-2 w-full select-none relative">
        {!canDelete && (
          <div className="text-center text-[11px] font-bold text-slate-500 bg-white border border-dashed border-slate-200 rounded-xl px-2.5 py-2">
            {'لسه جوه مهلة الصفر — الخروج ببلاش. الحذف من الجهاز اللي سجّل السيارة'}
          </div>
        )}
        <div
          ref={trackRef}
          className={`receipt-dtrack touch-none select-none${!canDelete ? ' opacity-50 pointer-events-none' : ''}`}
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
  }

  return (
    <div
      className={`self-contained mt-2 w-full flex flex-col gap-2.5 select-none relative`}
    >
      <div className="relative w-full">
        {/* THE paper — it IS the checkout button now. Tap once: armed (plain
            amber + static hint). Tap again: confirmed. No rings, no tape, no
            shake — the plate is the only actor (owner rule 2026-12-17). */}
        <div
          role="button"
          aria-label={CHECKOUT_PAPER_ARIA}
          aria-pressed={armed || undefined}
          aria-disabled={cooling || isLoading || undefined}
          onClick={handlePaperTap}
          onContextMenu={(e) => e.preventDefault()}
          ref={paperRef}
          className={`${PAPER_BASE_CLASS}${armed ? ' receipt-paper-armed' : ''}${cooling ? ' receipt-guard' : ''}${shredding ? ' receipt-paper-hidden' : ''}`}
        >
          <PaperContent vehicle={vehicle} computedCost={computedCost} duration={duration} parts={parts} />
        </div>

        {/* Drag-to-shred: vertical clipped strips of the paper fall
            progressively with the drag; dragging back unshreds them exactly
            (transform/opacity are pure functions of the drag progress). */}
        {shredding && (
          <div className="receipt-shred-layer" aria-hidden="true">
            {Array.from({ length: SHRED_STRIPS }, (_, index) => {
              const start = (index / SHRED_STRIPS) * 0.8;
              const local = Math.max(0, Math.min(1, (dragProgress - start) / 0.2));
              const dir = index % 2 === 0 ? -1 : 1;
              const left = (index / SHRED_STRIPS) * 100;
              const right = 100 - ((index + 1) / SHRED_STRIPS) * 100;
              return (
                <div
                  key={index}
                  className="receipt-shred-strip"
                  style={{
                    clipPath: `inset(0 ${right}% 0 ${left}%)`,
                    transform: `translate(${dir * (2 + index) * local}px, ${local * 340}px) rotate(${dir * (1 + index * 0.4) * local}deg)`,
                    opacity: 1 - local,
                    transition: dragging ? 'none' : 'transform 250ms ease, opacity 250ms ease',
                  }}
                >
                  <div className={`${PAPER_BASE_CLASS}${armed ? ' receipt-paper-armed' : ''}${cooling ? ' receipt-guard' : ''}`}>
                    <PaperContent vehicle={vehicle} computedCost={computedCost} duration={duration} parts={parts} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* The confirm is the confirmation (nothing flies — owner decision
            2026-12-16). Screen readers still get the spoken fact. */}
        {confirmed && <span className="sr-only" role="status">{'تم الخروج'}</span>}
      </div>

      {/* Delete slide — icon-only (owner rule: users are not readers). The
          bar fills solid dark red while dragging; lifting past 97% finishes
          the delete; lifting earlier snaps back and unshreds the paper.
          Folds away while the paper is armed. */}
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
