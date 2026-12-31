/* ── Renewal 5-coin flight (owner pick 2026-12-26, ported from the owner's
 * "renewal-steps 5 coins kalimba" prototype) ──────────────────────────────
 * Tapping a package card launches 5 pooled coins that hop from the card's
 * price to the renewal payment price slot; every landing climbs the slot amount a
 * fifth of the way, and the final landing snaps the full price with a
 * squash-pop (`.renewal-price-pop` in index.css). Conventions inherited
 * from plateFlight/ghostFlight:
 *   - fixed-position nodes on <body>, inline styles only (no Tailwind on
 *     runtime-built nodes), aria-hidden, dataset.rqFlight tagging
 *   - transform/opacity only, through the Web Animations API. The arc is a
 *     sampled quadratic Bézier with a constant coin scale, so the layer
 *     rasterizes once and is then pure compositor work
 *   - a fixed pool: nothing is created or destroyed on taps, so a burst of
 *     rapid taps costs zero garbage collection on 2017 Android
 *   - a throwing animate() must never hang the slot: the flight jumps to
 *     its final beat instantly (same philosophy as plateFlight)
 * The landing beats are plain timeouts (flight 400ms, stagger 65ms — the
 * prototype's exact numbers) because WAAPI has no per-keyframe callback.
 * Slots' visual state is owned by the caller; this module only flies coins
 * and reports beats. */

import { supportsPlateFlight } from './plateFlight';

export const RENEWAL_COIN_COUNT = 5;
export const RENEWAL_COIN_FLIGHT_MS = 400;
export const RENEWAL_COIN_STAGGER_MS = 65;
const ARC_SPREAD_PX = 24; // prototype: (i - centerIdx) * 24 horizontal fan
const ARC_BASE_PX = 24; // prototype: min(sy, ey) - 24 - |i - centerIdx| * 6
const ARC_STEP_PX = 6;
const COIN_SIZE_PX = 30;
const PATH_SAMPLES = 12; // same sampling philosophy as the ghost arc

export interface FlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface RenewalCoinFlightHandle {
  /** Resolves when the last coin has landed or the flight was swept. */
  landed: Promise<void>;
  /** Removes all coins immediately and resolves `landed`. */
  sweep: () => void;
}

/** The sampled keyframes of coin `index` (0..4): quadratic Bézier from the
 *  source center to the target center, fanned sideways and arched upward,
 *  visible mid-flight, fading over the last 15% of the path. */
export const buildCoinPathKeyframes = (
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  index: number,
): Keyframe[] => {
  const centerIdx = (RENEWAL_COIN_COUNT - 1) / 2;
  const spread = (index - centerIdx) * ARC_SPREAD_PX;
  const arc = ARC_BASE_PX + Math.abs(index - centerIdx) * ARC_STEP_PX;
  const mx = (sx + ex) / 2 + spread;
  const my = Math.min(sy, ey) - arc;
  const kfs: Keyframe[] = [];
  for (let s = 0; s <= PATH_SAMPLES; s++) {
    const u = s / PATH_SAMPLES;
    const inv = 1 - u;
    const x = inv * inv * sx + 2 * inv * u * mx + u * u * ex - COIN_SIZE_PX / 2;
    const y = inv * inv * sy + 2 * inv * u * my + u * u * ey - COIN_SIZE_PX / 2;
    const kf: Keyframe = {
      transform: `translate3d(${(Math.round(x * 10) / 10).toFixed(1)}px,${(Math.round(y * 10) / 10).toFixed(1)}px,0)`,
      opacity: u === 0 ? 0 : u <= 0.85 ? 1 : Math.max(0, (1 - u) / 0.15),
      easing: 'linear',
    };
    if (s > 0 && s < PATH_SAMPLES) kf.offset = u;
    kfs.push(kf);
  }
  return kfs;
};

const buildCoinNode = (): HTMLDivElement => {
  const el = document.createElement('div');
  el.dataset.rqFlight = 'renewal-coin';
  el.setAttribute('aria-hidden', 'true');
  el.textContent = 'ج';
  el.style.cssText =
    'position:fixed;top:0;left:0;width:' + COIN_SIZE_PX + 'px;height:' + COIN_SIZE_PX + 'px;'
    + 'border-radius:50%;background:#74e38c;border:2.5px solid #0d1722;color:#0d1722;'
    + 'font-size:13.6px;font-weight:900;line-height:1;display:flex;align-items:center;'
    + 'justify-content:center;z-index:9998;pointer-events:none;opacity:0;'
    + 'transform:translate3d(-9999px,-9999px,0);';
  return el;
};

const hideCoin = (coin: HTMLDivElement) => {
  coin.style.opacity = '0';
  coin.style.transform = 'translate3d(-9999px,-9999px,0)';
};

// The pool is module-level and fixed: 5 nodes created on the first flight,
// reused forever. fill:'none' + the parked transform means an idle coin is
// invisible without any bookkeeping.
const coinPool: HTMLDivElement[] = [];

interface Run {
  timers: number[];
  anims: Animation[];
  resolveLanded: () => void;
}

let current: Run | null = null;

/** Deterministic teardown: beats stop, animations cancel, coins park
 *  off-screen, `landed` resolves. Callers never hang on a swept flight. */
export function sweepAllRenewalCoins(): void {
  if (!current) return;
  const run = current;
  current = null;
  for (const timer of run.timers) clearTimeout(timer);
  for (const anim of run.anims) {
    try {
      anim.cancel();
    } catch {
      // A torn-down animation cannot cancel — nothing to clean up.
    }
  }
  for (const coin of coinPool) hideCoin(coin);
  run.resolveLanded();
}

export function launchRenewalCoinFlight(opts: {
  source: FlightRect;
  target: FlightRect;
  /** Beat callback: 0 = flight launched, 1..RENEWAL_COIN_COUNT = n coins landed. */
  onBeat: (landedCount: number) => void;
}): RenewalCoinFlightHandle | null {
  if (!supportsPlateFlight()) return null;
  sweepAllRenewalCoins();

  let resolveLanded!: () => void;
  const landed = new Promise<void>((resolve) => {
    resolveLanded = resolve;
  });
  const run: Run = { timers: [], anims: [], resolveLanded: () => resolveLanded() };
  current = run;

  while (coinPool.length < RENEWAL_COIN_COUNT) {
    const coin = buildCoinNode();
    document.body.appendChild(coin);
    coinPool.push(coin);
  }

  const sx = opts.source.left + opts.source.width / 2;
  const sy = opts.source.top + opts.source.height / 2;
  const ex = opts.target.left + opts.target.width / 2;
  const ey = opts.target.top + opts.target.height / 2;

  try {
    for (let i = 0; i < RENEWAL_COIN_COUNT; i++) {
      const anim = coinPool[i].animate(buildCoinPathKeyframes(sx, sy, ex, ey, i), {
        duration: RENEWAL_COIN_FLIGHT_MS,
        delay: i * RENEWAL_COIN_STAGGER_MS,
        easing: 'linear',
        fill: 'none',
      });
      run.anims.push(anim);
    }
  } catch {
    // A throwing animate (browser quirk, mid-navigation) must never leave
    // the slot stuck on a partial: land everything on the final beat now.
    opts.onBeat(RENEWAL_COIN_COUNT);
    sweepAllRenewalCoins();
    return { landed, sweep: sweepAllRenewalCoins };
  }

  opts.onBeat(0);
  for (let n = 1; n <= RENEWAL_COIN_COUNT; n++) {
    const landedCount = n;
    run.timers.push(
      window.setTimeout(() => {
        if (current !== run) return;
        opts.onBeat(landedCount);
        if (landedCount === RENEWAL_COIN_COUNT) sweepAllRenewalCoins();
      }, (landedCount - 1) * RENEWAL_COIN_STAGGER_MS + RENEWAL_COIN_FLIGHT_MS),
    );
  }

  return { landed, sweep: sweepAllRenewalCoins };
}
