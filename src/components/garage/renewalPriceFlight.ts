import { supportsPlateFlight } from './plateFlight';

export interface RenewalPriceFlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export const RENEWAL_PRICE_TAG_FLIGHT_MS = 820;
export const RENEWAL_PRICE_TAG_FALLBACK_MS = 1050;

export const buildRenewalPriceTagKeyframes = (dx: number, dy: number): Keyframe[] => {
  const frames: Keyframe[] = [];
  const steps = 20;

  for (let step = 0; step <= steps; step += 1) {
    const t = step / steps;
    if (t <= 0.6) {
      const p = t / 0.6;
      const arcLift = -Math.sin(p * Math.PI) * 58;
      const x = dx * p;
      const y = dy * (p * p) + arcLift;
      const rotation = (p - 0.5) * 26;
      frames.push({
        transform: `translate(calc(-50% + ${x.toFixed(1)}px), calc(-50% + ${y.toFixed(1)}px)) rotate(${rotation.toFixed(1)}deg) scale(${(0.88 + p * 0.52).toFixed(2)})`,
        opacity: 1,
        offset: t,
      });
    } else if (t <= 0.82) {
      const p = (t - 0.6) / 0.22;
      const hop = Math.sin(p * Math.PI) * 26;
      frames.push({
        transform: `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${(dy - hop).toFixed(1)}px)) rotate(4deg) scale(1.42)`,
        opacity: 1,
        offset: t,
      });
    } else {
      const p = (t - 0.82) / 0.18;
      const hop = Math.sin(p * Math.PI) * 9;
      frames.push({
        transform: `translate(calc(-50% + ${dx.toFixed(1)}px), calc(-50% + ${(dy - hop).toFixed(1)}px)) rotate(0deg) scale(1.48)`,
        opacity: Math.max(0, 1 - Math.max(0, (p - 0.6) / 0.4)),
        offset: t,
      });
    }
  }

  return frames;
};

interface ActivePriceTagFlight {
  element: HTMLSpanElement;
  animation: Animation | null;
  fallback: number;
  cancel: () => void;
}

let activeFlight: ActivePriceTagFlight | null = null;

export const sweepRenewalPriceTagFlight = () => {
  const flight = activeFlight;
  if (!flight) return;
  activeFlight = null;
  if (flight.fallback) window.clearTimeout(flight.fallback);
  flight.animation?.cancel();
  flight.element.remove();
};

export const launchRenewalPriceTagFlight = (opts: {
  source: RenewalPriceFlightRect;
  target: RenewalPriceFlightRect;
  label: string;
  onLand: () => void;
}): { cancel: () => void } | null => {
  sweepRenewalPriceTagFlight();

  if (!supportsPlateFlight()) {
    opts.onLand();
    return null;
  }

  const sourceX = opts.source.left + opts.source.width / 2;
  const sourceY = opts.source.top + opts.source.height / 2;
  const targetX = opts.target.left + opts.target.width / 2;
  const targetY = opts.target.top + opts.target.height / 2;
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const element = document.createElement('span');
  element.dataset.rqFlight = 'renewal-price-tag';
  element.setAttribute('aria-hidden', 'true');
  element.textContent = opts.label;
  element.style.cssText = [
    'position:fixed',
    `left:${sourceX}px`,
    `top:${sourceY}px`,
    'z-index:9998',
    'pointer-events:none',
    'white-space:nowrap',
    'font-variant-numeric:tabular-nums',
    'padding:4px 10px',
    'border:2px solid #0f172a',
    'border-radius:8px',
    'background:#fde047',
    'color:#0f172a',
    'font-size:16px',
    'font-weight:900',
    'box-shadow:3px 3px 0 #0f172a',
    'transform:translate(-50%,-50%)',
  ].join(';');

  let finished = false;
  const flight = {} as ActivePriceTagFlight;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (activeFlight === flight) activeFlight = null;
    if (flight.fallback) window.clearTimeout(flight.fallback);
    flight.element.remove();
    opts.onLand();
  };

  flight.element = element;
  flight.animation = null;
  flight.fallback = 0;
  flight.cancel = () => {
    if (activeFlight === flight) sweepRenewalPriceTagFlight();
  };
  activeFlight = flight;
  document.body.appendChild(element);

  try {
    flight.animation = element.animate(
      buildRenewalPriceTagKeyframes(dx, dy),
      { duration: RENEWAL_PRICE_TAG_FLIGHT_MS, easing: 'linear', fill: 'forwards' },
    );
    flight.animation.onfinish = finish;
  } catch {
    finish();
    return null;
  }

  flight.fallback = window.setTimeout(finish, RENEWAL_PRICE_TAG_FALLBACK_MS);
  return { cancel: flight.cancel };
};
