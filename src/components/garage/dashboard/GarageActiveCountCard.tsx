import { memo } from 'react';
import { Car } from 'lucide-react';
import { FlipNumber } from '../../ui/FlipNumber';
import { isLightColor } from '../../../utils/colors';

/**
 * GarageActiveCountCard
 *
 * The orange "active cars" count card on the garage dashboard. Shows the
 * FlipNumber counter (cars currently inside the garage) and a thin orange
 * bar with a Car icon below it.
 *
 * DISPLAY-ONLY (2026-11-23): previously both elements were buttons that
 * opened the active-vehicles list tab. The list was retired so attendants build
 * the typing habit — check-in and check-out both happen through the plate
 * input in RegistrationCard. The card no longer takes an onClick.
 *
 * Pure presentational component — no state, no effects, no back handlers.
 * Memoized so it only re-renders when `count` or `shimmerColor` change.
 *
 * Extracted Stage 1 of the structural refactor — follows the keypad
 * pattern (LicensePlateKeyboard / KeyButton): module-scope component,
 * memo() wrapped, zero hooks, 2 props only.
 */
interface GarageActiveCountCardProps {
  /** Number of cars currently inside the garage. */
  count: number;
  /** Shimmer/accent color for the orange bar — usually garage.shimmerColor. */
  shimmerColor: string;
  /** Tier 2 live-room connection state — drives the small live pill. */
  liveStatus?: 'connecting' | 'live' | 'reconnecting';
}

export const GarageActiveCountCard = memo(function GarageActiveCountCard({
  count,
  shimmerColor,
  liveStatus,
}: GarageActiveCountCardProps) {
  return (
    <div className="self-contained bg-[#faf9f6] dark:bg-slate-900 border border-slate-150 dark:border-slate-800 rounded-[2rem] overflow-hidden flex flex-col items-center pt-4 md:pt-10 [@media(max-height:500px)]:pt-2 w-full relative shrink-0 elev-panel">
      <div className="mb-4 md:mb-10 [@media(max-height:500px)]:mb-2 w-full flex justify-center">
        <div className="relative flex flex-col items-center w-full px-4 md:px-8">
          {/* Visual grammar (G2): label-on-top, same as the balance card
            and the report stat tiles — the counter no longer floats
            without context. */}
          <span className="text-xs md:text-sm font-bold text-slate-500 dark:text-slate-400 mb-2 [@media(max-height:500px)]:mb-1">
            {'السيارات بالداخل'}
          </span>
          <FlipNumber value={count} size="lg" displayDigits="arabic" />
        </div>
      </div>

      <div
        className="w-full h-6 md:h-7 [@media(max-height:500px)]:h-5 relative overflow-hidden flex items-center justify-center shrink-0"
        style={{
          backgroundColor: shimmerColor,
        }}
      >
        <div className="absolute inset-0 flex items-center justify-center z-20 pointer-events-none">
          <div
            className={`w-7 h-7 md:w-8 md:h-8 [@media(max-height:500px)]:w-6 [@media(max-height:500px)]:h-6 rounded-full flex items-center justify-center border-2 shadow-md ${
              isLightColor(shimmerColor) ? "text-slate-900" : "text-white"
            }`}
            style={{
              backgroundColor: shimmerColor,
              borderColor: `${shimmerColor}80`,
            }}
          >
            <Car
              className={`w-3.5 h-3.5 md:w-4 md:h-4 [@media(max-height:500px)]:w-3 [@media(max-height:500px)]:h-3 ${
                isLightColor(shimmerColor) ? "text-slate-900" : "text-white"
              }`}
            />
          </div>
        </div>
        {/* Owner request 2026-12-10: the live pill moved out of the counter
            area (it stretched the card) into the orange bar beside the car
            icon. Translucent white keeps it readable on any shimmer color.
            Positioned with transform-only centering — GPU contract holds. */}
        {liveStatus === 'live' && (
          <span
            className="absolute end-3 top-1/2 -translate-y-1/2 z-20 inline-flex items-center gap-1.5 rounded-full bg-white/85 px-2.5 py-0.5 text-[10px] font-bold text-emerald-600"
            aria-label="مباشر"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
            {'مباشر'}
          </span>
        )}
        {liveStatus === 'reconnecting' && (
          <span
            className="absolute end-3 top-1/2 -translate-y-1/2 z-20 inline-flex items-center gap-1.5 rounded-full bg-white/85 px-2.5 py-0.5 text-[10px] font-bold text-amber-600"
            aria-label="جاري إعادة الاتصال"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
            {'جاري إعادة الاتصال'}
          </span>
        )}
      </div>
    </div>
  );
});

GarageActiveCountCard.displayName = 'GarageActiveCountCard';
