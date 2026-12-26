import { memo } from 'react';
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
 * Owner decision 2026-12-17 (after the counter froze live AGAIN): the
 * "adds up once it lands" gate is deleted as if it never existed. The
 * number is the truth, instantly — the falling plate is pure decoration
 * and can no longer hold the count back. Correctness beats choreography.
 *
 * Memoized so it only re-renders when `count` or `shimmerColor` change.
 */
interface GarageActiveCountCardProps {
  /** Number of cars currently inside the garage. */
  count: number;
  /** Shimmer/accent color for the colored bar — usually garage.shimmerColor. */
  shimmerColor: string;
}

export const GarageActiveCountCard = memo(function GarageActiveCountCard({
  count,
  shimmerColor,
}: GarageActiveCountCardProps) {
  const light = isLightColor(shimmerColor);

  return (
    <div
      data-rq-counter
      className="self-contained bg-white dark:bg-slate-900 border border-[rgba(13,23,34,0.22)] dark:border-slate-800 rounded-[20px] overflow-hidden flex flex-col items-center pt-4 md:pt-10 [@media(max-height:500px)]:pt-2 w-full relative shrink-0 shadow-[0_4px_12px_rgba(13,23,34,0.16)]"
    >
      <div className="mb-4 md:mb-10 [@media(max-height:500px)]:mb-2 w-full flex justify-center">
        <div className="relative flex flex-col items-center w-full px-4 md:px-8">
          <div dir="ltr" className="flex gap-1.5 sm:gap-2 items-center justify-center p-2" data-testid="inside-count-digits">
            {count.toString().split('').map((digit, index) => (
              <div
                key={index}
                className="relative w-20 h-32 md:w-32 md:h-48 [@media(max-height:500px)]:w-14 [@media(max-height:500px)]:h-20 [@media(max-width:280px)]:w-12 [@media(max-width:280px)]:h-18 rounded-[14px] bg-[#0d1722] dark:bg-white overflow-hidden border border-slate-800 dark:border-slate-100 flex items-center justify-center select-none"
              >
                <span className="text-white dark:text-slate-900 text-8xl md:text-[9rem] [@media(max-height:500px)]:text-6xl [@media(max-width:280px)]:text-5xl font-black font-mono leading-none tracking-tight tabular-nums">
                  {formatArabicDigits(digit)}
                </span>
                <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-[1px] bg-white/[0.14] dark:bg-slate-400/40 pointer-events-none" />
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
