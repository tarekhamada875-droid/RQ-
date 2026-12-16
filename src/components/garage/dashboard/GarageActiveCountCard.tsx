import { memo, useEffect, useState } from 'react';
import { FlipNumber } from '../../ui/FlipNumber';
import { isLightColor } from '../../../utils/colors';

/**
 * GarageActiveCountCard
 *
 * The accent-color "active cars" count card on the garage dashboard. The
 * number (FlipNumber) stands alone on top; the phrase "السيارات بالداخل"
 * sits centered inside the colored bar below it (owner demo decision
 * 2026-12-16 — label on the bar, number floating free; phrase only, no
 * icon: the bar itself is the visual).
 *
 * Owner wind system (demo wind-flow, 2026-12-16): the counter is the
 * payoff of every check-in/check-out — when the notebook-true count
 * changes, the number pulses once (`.count-bump`, transform-only). The
 * pulse fires whenever the count CHANGES, never on first paint — a fresh
 * mount that reads the same number as before is not news. The card still
 * unmounts while a receipt is open (owner request 2026-12-10), so the
 * last-seen count lives at module scope: a count that changed off-screen
 * still bumps the moment the card returns.
 *
 * Memoized so it only re-renders when `count` or `shimmerColor` change.
 */
interface GarageActiveCountCardProps {
  /** Number of cars currently inside the garage. */
  count: number;
  /** Shimmer/accent color for the colored bar — usually garage.shimmerColor. */
  shimmerColor: string;
}

let lastSeenCount: number | null = null;

export const GarageActiveCountCard = memo(function GarageActiveCountCard({
  count,
  shimmerColor,
}: GarageActiveCountCardProps) {
  const [bumping, setBumping] = useState(false);

  useEffect(() => {
    if (lastSeenCount !== null && count !== lastSeenCount) setBumping(true);
    lastSeenCount = count;
  }, [count]);

  const light = isLightColor(shimmerColor);

  return (
    <div className="self-contained bg-[#faf9f6] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-[2rem] overflow-hidden flex flex-col items-center pt-4 md:pt-10 [@media(max-height:500px)]:pt-2 w-full relative shrink-0 elev-panel">
      <div className="mb-4 md:mb-10 [@media(max-height:500px)]:mb-2 w-full flex justify-center">
        <div className="relative flex flex-col items-center w-full px-4 md:px-8">
          <div
            className={bumping ? 'count-bump' : undefined}
            onAnimationEnd={() => setBumping(false)}
          >
            <FlipNumber value={count} size="lg" displayDigits="arabic" />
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
