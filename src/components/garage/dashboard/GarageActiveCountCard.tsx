import { memo, useEffect, useRef, useState } from 'react';
import { formatArabicDigits } from '../../../utils/plates';
import { isLightColor } from '../../../utils/colors';

/**
 * GarageActiveCountCard
 *
 * The accent-color "active cars" count card on the garage dashboard. The
 * number stands alone on top as static scoreboard tiles (no digit roll, no
 * bump — owner rule 2026-12-16: the plate is the only actor); the phrase
 * "السيارات بالداخل" sits centered inside the colored bar below it (owner
 * demo decision 2026-12-16 — label on the bar, number floating free).
 *
 * Owner wind system: the counter is the payoff of a check-in. While the
 * plate copy is falling (holdCounterForLanding), the card freezes its
 * displayed number — the notebook-true count may already have changed
 * underneath, but the owner rule is "it adds up once it lands": the new
 * number shows exactly when releaseCounterLanding() fires at the landing
 * beat. The dashboard hides this card visually while a receipt is open
 * (owner request 2026-12-10) but never unmounts it, so the last-shown count
 * survives the hidden window.
 *
 * Memoized so it only re-renders when `count` or `shimmerColor` change.
 */
interface GarageActiveCountCardProps {
  /** Number of cars currently inside the garage. */
  count: number;
  /** Shimmer/accent color for the colored bar — usually garage.shimmerColor. */
  shimmerColor: string;
}

// ── Landing gate (module scope — the flight lives outside React) ─────────
// Counted, not boolean (owner live-report 2026-12-17: the counter stuck at 2
// then jumped to 8): every falling plate holds once and releases exactly
// once, so an overlapping second check-in can never be unfrozen by the
// first plate's landing — and a release can never orphan a hold.
let counterHoldDepth = 0;
let counterReleaseListeners: Array<() => void> = [];

/** Freeze the displayed number: a plate is falling towards this card. */
export function holdCounterForLanding(): void {
  counterHoldDepth += 1;
}

/** The plate landed — reveal the notebook-true count when the LAST
 *  airborne plate of this burst has landed. */
export function releaseCounterLanding(): void {
  if (counterHoldDepth <= 0) return;
  counterHoldDepth -= 1;
  if (counterHoldDepth > 0) return;
  const listeners = counterReleaseListeners;
  counterReleaseListeners = [];
  for (const listener of listeners) listener();
}

export function isCounterHeld(): boolean {
  return counterHoldDepth > 0;
}

function subscribeCounterRelease(listener: () => void): () => void {
  counterReleaseListeners.push(listener);
  return () => {
    counterReleaseListeners = counterReleaseListeners.filter((fn) => fn !== listener);
  };
}

let lastShownCount: number | null = null;

export const GarageActiveCountCard = memo(function GarageActiveCountCard({
  count,
  shimmerColor,
}: GarageActiveCountCardProps) {
  const countRef = useRef(count);
  countRef.current = count;
  const [, setReleaseTick] = useState(0);

  useEffect(() => subscribeCounterRelease(() => setReleaseTick((tick) => tick + 1)), []);

  const shown = isCounterHeld() && lastShownCount !== null ? lastShownCount : count;

  useEffect(() => {
    lastShownCount = shown;
  }, [shown]);

  const light = isLightColor(shimmerColor);

  return (
    <div
      data-rq-counter
      className="self-contained bg-[#faf9f6] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[2rem] overflow-hidden flex flex-col items-center pt-4 md:pt-10 [@media(max-height:500px)]:pt-2 w-full relative shrink-0 elev-panel"
    >
      <div className="mb-4 md:mb-10 [@media(max-height:500px)]:mb-2 w-full flex justify-center">
        <div className="relative flex flex-col items-center w-full px-4 md:px-8">
          <div dir="ltr" className="flex gap-1.5 sm:gap-2 items-center justify-center p-2" data-testid="inside-count-digits">
            {shown.toString().split('').map((digit, index) => (
              <div
                key={index}
                className="relative w-20 h-32 md:w-32 md:h-48 [@media(max-height:500px)]:w-14 [@media(max-height:500px)]:h-20 [@media(max-width:280px)]:w-12 [@media(max-width:280px)]:h-18 rounded-2xl md:rounded-xl bg-slate-900 dark:bg-white overflow-hidden border border-slate-800 dark:border-slate-100 flex items-center justify-center select-none"
              >
                <span className="text-white dark:text-slate-900 text-8xl md:text-[9rem] [@media(max-height:500px)]:text-6xl [@media(max-width:280px)]:text-5xl font-black font-mono leading-none tracking-tight tabular-nums">
                  {formatArabicDigits(digit)}
                </span>
                <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-[1px] bg-black/40 dark:bg-slate-300 pointer-events-none opacity-40" />
              </div>
            ))}
          </div>
        </div>
      </div>

      <div
        className="w-full h-6 md:h-7 [@media(max-height:500px)]:h-5 relative overflow-hidden flex items-center justify-center shrink-0"
        style={{
          backgroundColor: shimmerColor,
        }}
      >
        <span
          className={`relative z-20 text-xs md:text-sm font-black select-none ${
            light ? 'text-slate-900' : 'text-white'
          }`}
        >
          {'السيارات بالداخل'}
        </span>
      </div>
    </div>
  );
});

GarageActiveCountCard.displayName = 'GarageActiveCountCard';
