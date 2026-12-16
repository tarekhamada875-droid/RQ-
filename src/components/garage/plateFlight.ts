import { getPlateParts, formatArabicDigits } from '../../utils/plates';

/**
 * plateFlight — the one motion language of the garage (owner wind system,
 * refined against issue #1148 and the owner's choreography spec, 2026-12-16).
 *
 * The plate is the only actor. One builder builds the physical Egyptian-plate
 * copy; two directions fly it:
 *  - 'down' (check-in): the plate falls from the input into the counter card
 *    and vanishes the moment it lands — the counter adds up on that beat.
 *  - 'up' (check-out): the receipt and the delete bar stay still; only the
 *    plate flutters up off the screen — the car is outside now.
 *
 * Every flight is a self-contained fixed-position copy on <body> (inline
 * styles only — no Tailwind in runtime-built nodes), transform/opacity only.
 * `landed` resolves on finish AND on cancel/sweep, so callers can gate UI
 * beats (the counter reveal) on it without ever hanging.
 */

export const PLATE_FLIGHT_MS = 950;

export const supportsPlateFlight = () =>
  typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.animate === 'function';

export interface PlateRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const plateFlightSlot = (ch: string, mono: boolean) =>
  '<div style="flex:1;height:100%;display:flex;align-items:center;justify-content:center;border-bottom:2px solid #e2e8f0">'
  + '<span style="font-weight:900;font-size:28px;line-height:1;color:#020617;'
  + (mono ? 'font-family:ui-monospace,monospace' : '') + '">' + ch + '</span></div>';

export const buildFlyingPlateNode = (plate: string, origin: PlateRect): HTMLElement | null => {
  if (!supportsPlateFlight()) return null;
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

interface LiveFlight {
  el: HTMLElement;
  finish: () => void;
}

const liveFlights = new Set<LiveFlight>();

/** Deterministic teardown: every live flight copy leaves the DOM at once. */
export function sweepAllPlateFlights(): void {
  for (const flight of Array.from(liveFlights)) flight.finish();
}

export interface PlateFlightHandle {
  /** Resolves when the copy has landed (down) or left sight (up) — also on sweep/cancel. */
  landed: Promise<void>;
  /** Removes the copy immediately and resolves `landed`. */
  sweep: () => void;
}

export function launchPlateFlight(opts: {
  plate: string;
  origin: PlateRect;
  direction: 'down' | 'up';
  /** For 'down': the rect the plate lands on (the counter card). When missing
   *  or still hidden (zero rect), the plate falls out past the viewport bottom. */
  target?: PlateRect | null;
}): PlateFlightHandle | null {
  const el = buildFlyingPlateNode(opts.plate, opts.origin);
  if (!el) return null;
  document.body.appendChild(el);

  let resolveLanded!: () => void;
  const landed = new Promise<void>((resolve) => { resolveLanded = resolve; });

  const finish = () => {
    if (!liveFlights.delete(entry)) return;
    el.remove();
    resolveLanded();
  };
  const entry: LiveFlight = { el, finish };
  liveFlights.add(entry);

  const track = (anim: Animation) => {
    anim.onfinish = finish;
    anim.oncancel = finish;
  };

  if (opts.direction === 'up') {
    const anim = el.animate(
      [
        { transform: 'translateY(0) rotate(0deg)', opacity: 1 },
        { transform: 'translateY(-14%) rotate(2deg)', opacity: 1, offset: 0.2 },
        { transform: 'translateY(-55vh) rotate(-2.5deg)', opacity: 0.9, offset: 0.55 },
        { transform: 'translateY(-110vh) rotate(2deg)', opacity: 0.4, offset: 0.85 },
        { transform: 'translateY(-130vh) rotate(-1.5deg)', opacity: 0 }
      ],
      { duration: PLATE_FLIGHT_MS, easing: 'ease-out', fill: 'forwards' }
    );
    track(anim);
    return { landed, sweep: finish };
  }

  const target = opts.target;
  const hasTarget = !!target && target.height > 0;
  const drop = hasTarget
    ? (target!.top + target!.height * 0.5) - (opts.origin.top + opts.origin.height * 0.5)
    : (typeof window !== 'undefined' ? window.innerHeight - opts.origin.top : 400) + 60;
  const anim = el.animate(
    [
      { transform: 'translateY(0) rotate(0deg) scale(1)', opacity: 1 },
      { transform: 'translateY(18%) rotate(4deg) scale(0.97)', opacity: 1, offset: 0.22 },
      { transform: 'translateY(' + Math.round(drop * 0.62) + 'px) rotate(-4deg) scale(0.9)', opacity: 1, offset: 0.58 },
      { transform: 'translateY(' + Math.round(drop * 0.97) + 'px) rotate(2deg) scale(0.8)', opacity: 0.9, offset: 0.86 },
      { transform: 'translateY(' + Math.round(drop) + 'px) rotate(0deg) scale(0.7)', opacity: 0 }
    ],
    { duration: PLATE_FLIGHT_MS, easing: 'ease-in', fill: 'forwards' }
  );
  track(anim);
  return { landed, sweep: finish };
}
