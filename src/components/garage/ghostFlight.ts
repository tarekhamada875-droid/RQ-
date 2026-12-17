/* ── Fly-to-plate physics (owner spec 2026-12-02) ─────────────────────────
 * Keys launch a ghost character from the key's center to the target slot's
 * center. GPU-only: ghosts animate transform ONLY (translate3d + scale),
 * never fontSize/width/height/top/left, 50% 50% origin, flat (no shadow or
 * blur). The pool is fixed — nothing is created or destroyed on taps, so a
 * burst of rapid taps costs zero garbage collection on 2017 Android.
 * State remains the single source of truth: the character is committed to
 * the draft at launch; the flight only hides the slot until impact. */
export const FLIGHT_MS = 260; // owner pick 2026-12-02 (options round A): 200ms read as too fast to follow
export const SETTLE_MS = 160; // the 4.5→1 landing shrink needs a longer beat than 1.5→1 did; ≤180ms physics cap
export const SHRINK_MS = 100;
export const SHAKE_MS = 150;
/* Owner request 2026-12-04: the ghost flies 50% BIGGER than the key/slot
 * glyph. Owner request 2026-12-05: 2X that flight size — scale(3) for the
 * whole flight. Owner request 2026-12-06: 50% bigger AGAIN — scale(4.5)
 * for the whole flight — and the settle shrinks it into the slot (4.5 → 1).
 * Only the flying ghost is oversized; the character committed to state and
 * the slot's real glyph stay at their normal size. The scale is CONSTANT for
 * the whole flight, so the ghost layer rasterizes ONCE and is then pure
 * compositor work — no per-frame re-raster on 2-3GB RAM Android (the layer
 * is ~180×216px at scale 4.5, trivial for a 2017 GPU). */
export const FLIGHT_SCALE = 4.5;
export const GHOST_POOL_SIZE = 6;
export const NUM_SLOTS = 4;
export const LET_SLOTS = 4; // letters half holds up to 4 — same cap the keypad always had (plates.ts getCleanPlate)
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
export const GHOST_BASE =
  'fixed left-0 top-0 z-[70] pointer-events-none flex items-center justify-center invisible '
  + 'w-10 h-12 sm:w-14 sm:h-16 md:w-20 md:h-24 will-change-transform [backface-visibility:hidden]';
export const NUM_CHAR_CLASSES = 'font-mono font-black tabular-nums text-2xl sm:text-4xl md:text-5xl lg:text-6xl';
export const LET_CHAR_CLASSES = 'font-black text-2xl sm:text-4xl md:text-5xl lg:text-6xl';

export const isDigitChar = (c: string) => /[0-9\u0660-\u0669\u06F0-\u06F9]/.test(c);
export const digitCount = (s: string) => {
  let n = 0;
  for (const c of s) if (isDigitChar(c)) n++;
  return n;
};
// getCleanPlate output is letters+numbers only, so letters = length - digits.
export const letterCount = (s: string) => s.length - digitCount(s);

/** The 13 sampled keyframes of the curved key→slot path (arc + easing). */
export const buildFlightKeyframes = (x1: number, y1: number, x2: number, y2: number): Keyframe[] => {
  const kfs: Keyframe[] = [];
  for (let i = 0; i <= FLIGHT_ARC_SAMPLES; i++) {
    const p = FLIGHT_PROG[i];
    const x = x1 + (x2 - x1) * p;
    const y = y1 + (y2 - y1) * p + FLIGHT_ARC_PX * 4 * p * (1 - p);
    const kf: Keyframe = { transform: `translate3d(${x}px,${y}px,0) scale(${FLIGHT_SCALE})`, easing: 'linear' };
    if (i > 0 && i < FLIGHT_ARC_SAMPLES) kf.offset = i / FLIGHT_ARC_SAMPLES;
    kfs.push(kf);
  }
  return kfs;
};

/** Dress a pool ghost with the character it carries, in the slot's font. */
export const applyGhostLook = (ghost: HTMLDivElement, ch: string, isDigit: boolean) => {
  ghost.textContent = ch;
  ghost.className = `${GHOST_BASE} ${isDigit ? NUM_CHAR_CLASSES : LET_CHAR_CLASSES} text-slate-950`;
};

export const releaseGhost = (ghost: HTMLDivElement) => {
  ghost.style.visibility = '';
  ghost.style.transform = 'translate3d(-9999px,-9999px,0)';
  ghost.textContent = '';
  delete ghost.dataset.busy;
};

export const acquireGhost = (pool: (HTMLDivElement | null)[]): HTMLDivElement | null => {
  for (const g of pool) {
    if (g && !g.dataset.busy) {
      g.dataset.busy = '1';
      return g;
    }
  }
  return null; // pool exhausted → caller lands the character instantly
};
