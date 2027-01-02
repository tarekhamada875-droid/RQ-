import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * GPU-only rendering contract (owner perf plan 2026-12-01, Part 2).
 *
 * The owner's plan: 60fps on 2017–2020 Android (2–3GB RAM) with ZERO color
 * or layout changes. These rules are enforced here so they cannot regress:
 *   1. Press feedback animates ONLY the transform (compositor property) —
 *      never colors, box-shadow, or layout properties.
 *   2. No stylesheet animates top/left/right/bottom/width/height/margin/
 *      padding/box-shadow.
 *   3. The checkout banner entrance is translate3d + opacity only.
 *   4. touch-action is NOT set in src/index.css — the zoom lock (permanent
 *      owner rule) keeps that authority in index.html; elements opt into
 *      touch-action: manipulation via the Tailwind touch-manipulation class
 *      in JSX, which intersects with (never weakens) html/body pan-x pan-y.
 *   5. No backdrop-blur / backdrop-filter anywhere in src.
 *   6. Numbers that change while reading (timers, counters, balances, plate
 *      digits) render with tabular-nums.
 *   7. Dense cards carry layout+style containment.
 *   8. Static soft card/pop-up shadows are allowed (owner decision
 *      2026-12-26, superseding the 2026-12-01 solid-surfaces-only choice for
 *      splash elements) — painted once, never animated, weak-phone-safe.
 */
const root = process.cwd();
const indexCss = readFileSync(join(root, 'src', 'index.css'), 'utf8');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const srcFiles = walk(join(root, 'src'));
const tsFiles = srcFiles.filter((f) => /\.(tsx|ts)$/.test(f) && !/\.test\.(tsx|ts)$/.test(f));
const tsxSources = tsFiles.filter((f) => f.endsWith('.tsx')).map((f) => ({
  path: f,
  content: readFileSync(f, 'utf8'),
}));

describe('GPU-only rendering contract (owner perf plan 2026-12-01)', () => {
  it('defines the tactile press as a transform-only 110ms transition', () => {
    expect(indexCss).toMatch(/\.tactile-press\s*\{[^}]*transition:\s*transform\s+110ms\s+ease-out/);
    expect(indexCss).toMatch(/\.tactile-press:active\s*\{[^}]*transform:\s*scale3d\(0\.97,\s*0\.97,\s*1\)/);
    // The tactile press must not set touch-action — the zoom-lock contract
    // reserves touch-action declarations for index.html (zoomLockContract.test.ts).
    expect(indexCss).not.toMatch(/touch-action\s*:/);
  });

  it('never animates layout or paint-heavy properties in CSS', () => {
    // Collect every transition / animation longhand + shorthand value in
    // index.css and forbid layout/box-shadow properties inside them.
    const animated = indexCss.match(/(transition|animation)(?!-):[^;{}]+/g) ?? [];
    expect(animated.length).toBeGreaterThan(0); // the rules below exist
    for (const rule of animated) {
      expect(rule).not.toMatch(/\b(top|left|right|bottom|width|height|margin|padding|box-shadow)\b/);
    }
  });

  it('mounts the checkout banner with GPU-only translate3d + opacity', () => {
    expect(indexCss).toMatch(/\.plate-checkout-in\s*\{[^}]*animation:\s*plate-checkout-in\s+120ms\s+ease-out/);
    const keyframes = indexCss.match(/@keyframes plate-checkout-in\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(keyframes).toContain('translate3d');
    expect(keyframes).toContain('opacity');
    expect(keyframes).not.toMatch(/\b(top|left|width|height|margin|box-shadow)\b/);
  });

  it('keeps card containment on the dense card roots', () => {
    expect(indexCss).toMatch(/\.self-contained\s*\{[^}]*contain:\s*layout\s+style/);
    const expected = [
      'src/components/garage/subscribers/SubscriberCard.tsx',
      'src/components/garage/dashboard/GarageActiveCountCard.tsx',
    ];
    for (const rel of expected) {
      const content = readFileSync(join(root, rel), 'utf8');
      expect(content).toContain('self-contained');
    }
  });

  it('has no backdrop blur anywhere in src (solid overlays only)', () => {
    const offenders = srcFiles
      .filter((f) => !/\.test\.(tsx|ts)$/.test(f))
      .filter((f) => /backdrop-blur|backdrop-filter/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('keeps splash markup free of inline shadow values; pop-up shadows come from CSS classes', () => {
    // Owner decision 2026-12-26 (supersedes the 2026-12-01 solid-surfaces-only
    // choice for these elements): soft STATIC shadows are allowed on cards and
    // pop-ups app-wide. index.html keeps no hardcoded shadow values — pop-up
    // shadows come from the standard CSS classes (.rq-update-toast,
    // .rq-install-toast, .elev-panel), painted once, safe on weak phones.
    // Still forbidden: animating box-shadow (enforced by the CSS rule above).
    expect(indexHtml).not.toContain('0 8px 24px');
    expect(indexHtml).not.toContain('0 10px 25px');
    expect(indexHtml).toContain("bar.className = 'rq-update-toast rq-update-pill'");
    expect(indexHtml).toContain("toast.className = 'rq-install-toast'");
  });

  it('uses the update pop-up dialog with an explicit update-now action', () => {
    // Owner decision (update-now only, 2026-12-28): the update notice offers a
    // single "update now" button that posts SKIP_WAITING to the waiting
    // worker — the worker activates, clientsClaim takes over, and the guarded
    // controllerchange listener reloads to the new version. There is no
    // dismiss action and no entrance animation: the modal stays up until the
    // user updates. The pop-up is a normal dialog card (role=dialog).
    expect(indexHtml).toContain("bar.className = 'rq-update-toast rq-update-pill'");
    expect(indexHtml).toContain("msg.textContent = 'إصدار جديد'");
    expect(indexHtml).toContain("updateNow.textContent = 'تحديث الآن'");
    expect(indexHtml).toContain("reg.waiting.postMessage({ type: 'SKIP_WAITING' })");
    expect(indexHtml).toContain("setAttribute('role', 'dialog')");
    expect(indexHtml).not.toContain("apply.textContent = 'إغلاق'");
    expect(indexHtml).not.toContain('rqRemovePopup(bar)');
    expect(indexHtml).not.toContain('bar.animate');
  });

  it('keeps update and install notifications as centered modal pop-ups', () => {
    // Owner requirement 2026-12-26: normal pop-ups with a dimmed backdrop
    // that blocks the app until every pop-up is closed (rqRemovePopup drops
    // the layer with the last card). Appearing never reloads or clears
    // in-progress data entry, and nothing stays bottom-anchored.
    expect(indexHtml).toContain("layer.id = 'rq-popup-layer'");
    expect(indexHtml).toContain('background:rgba(0,0,0,0.5)');
    expect(indexHtml).toContain('pointer-events:auto');
    expect(indexHtml).toContain('rqRemovePopup');
    expect(indexHtml).not.toContain('bottom:calc(18px + env(safe-area-inset-bottom))');
    expect(indexHtml).not.toContain('aboveUpdate');
  });

  it('renders live-updating numbers with tabular-nums', () => {
    const expected = [
      'src/components/garage/dashboard/GarageActiveCountCard.tsx',         // cars-inside counter
      'src/components/garage/dashboard/GarageSubscriptionCard.tsx',        // credit balance
      'src/components/garage/ghostFlight.ts',                              // plate + ghost digits (classes the plate slots import)
      'src/components/ui/EgyptianPlate.tsx',                               // plate digits everywhere
    ];
    for (const rel of expected) {
      const content = readFileSync(join(root, rel), 'utf8');
      expect(content).toContain('tabular-nums');
    }
  });

  it('keeps the tactile press on the high-frequency controls', () => {
    const registrationCard = readFileSync(join(root, 'src/components/garage/RegistrationCard.tsx'), 'utf8');
    const rateButtons = readFileSync(join(root, 'src/components/garage/CheckInRateButtons.tsx'), 'utf8');
    // ساعة + مبيت rate buttons and the red checkout button.
    const tactileCount = (registrationCard.match(/tactile-press/g)?.length ?? 0)
      + (rateButtons.match(/tactile-press/g)?.length ?? 0);
    expect(tactileCount).toBeGreaterThanOrEqual(3);
    const keyboard = readFileSync(join(root, 'src/components/garage/LicensePlateKeyboard.tsx'), 'utf8');
    expect(keyboard).toContain('tactile-press');
  });

  it('removed every color/all-property transition utility from components', () => {
    const offenders = tsxSources
      .filter(({ content }) => /transition-(all|colors)/.test(content))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  // ── Physics feel pass (owner request 2026-12-01) ────────────────────
  // Mistral-grade arrival/spring motion ON the low-end-Android constraint:
  // compositor properties only, ≤180ms, fill-mode backwards (nothing
  // lingers), no reduced-motion gate (owner decision 2026-12-13: animations
  // always play), and the will-change quota (1, the legacy debit arrow) after
  // the offline guide was retired (owner decision 2026-12-19).
  it('defines the arrival physics as transform+opacity compositor animations', () => {
    expect(indexCss).toMatch(/\.screen-arrive\s*\{[^}]*animation:\s*arrive-in-kf\s+150ms\s+ease-out\s+backwards/);
    expect(indexCss).toMatch(/\.screen-slide\s*\{[^}]*animation:\s*screen-slide-kf\s+180ms\s+ease-out\s+backwards/);
    expect(indexCss).toMatch(/\.arrive-in\s*\{[^}]*animation:\s*arrive-in-kf\s+140ms\s+ease-out\s+backwards/);
    expect(indexCss).toMatch(/\.arrive-pending\s*\{\s*opacity:\s*0/);
    for (const name of ['arrive-in-kf', 'screen-slide-kf']) {
      const keyframes = indexCss.match(new RegExp(`@keyframes ${name}\\s*\\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';
      expect(keyframes).toContain('translate3d');
      expect(keyframes).toContain('opacity');
      expect(keyframes).not.toMatch(/\b(top|left|right|bottom|width|height|margin|padding|box-shadow|background)\b/);
    }
  });

  it('springs dialogs in with a capped overshoot curve and fades the backdrop', () => {
    expect(indexCss).toMatch(/\.modal-arrive\s*\{[^}]*animation:\s*modal-arrive-kf\s+150ms\s+cubic-bezier\(0\.34,\s*1\.3,\s*0\.64,\s*1\)\s+backwards/);
    expect(indexCss).toMatch(/\.backdrop-arrive\s*\{[^}]*animation:\s*backdrop-arrive-kf\s+150ms\s+ease-out\s+backwards/);
    const modalKf = indexCss.match(/@keyframes modal-arrive-kf\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(modalKf).toContain('scale3d');
    expect(modalKf).not.toMatch(/\b(top|left|width|height|margin|box-shadow)\b/);
    // One choke point: every dialog in the app inherits the physics.
    const shell = readFileSync(join(root, 'src/components/ui/ModalShell.tsx'), 'utf8');
    expect(shell).toContain('modal-arrive');
    expect(shell).toContain('backdrop-arrive');
  });

  it('caps the pure-CSS stagger so groups never queue up', () => {
    expect(indexCss).toMatch(/\.arrive-group > \*/);
    const delays = [...indexCss.matchAll(/\.arrive-group > \*:nth-child\((?:\d+|n\+\d+)\)\s*\{\s*animation-delay:\s*(\d+)ms/g)].map((m) => Number(m[1]));
    expect(delays.length).toBeGreaterThanOrEqual(3);
    for (const delay of delays) expect(delay).toBeLessThanOrEqual(140);
  });

  it('plays the physics unconditionally — no prefers-reduced-motion gate anywhere (owner decision 2026-12-13)', () => {
    // The gating the physics section used to have was removed app-wide by
    // owner decision 2026-12-13: animations never follow the device's
    // reduced-motion setting. Prose comments may mention the decision; the
    // assertion strips comments so only real CSS counts.
    const cssWithoutComments = indexCss.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssWithoutComments).not.toContain('prefers-reduced-motion');
    // arrive-pending stays invisible only until its animation starts; with
    // animations unconditionally playing it always resolves to visible.
    expect(indexCss).toMatch(/\.arrive-pending\s*\{[^}]*opacity:\s*0/);
  });

  it('keeps the will-change quota: 1 legacy debit arrow, none added', () => {
    // Strip comments first — prose mentions of will-change must not count.
    const cssWithoutComments = indexCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const occurrences = cssWithoutComments.match(/will-change:/g)?.length ?? 0;
    expect(occurrences).toBe(1);
    // The physics pass adds no will-change of its own.
    for (const file of ['src/components/ui/Arrive.tsx', 'src/components/ui/ModalShell.tsx', 'src/components/garage/dashboard/GarageActiveCountCard.tsx']) {
      expect(readFileSync(join(root, file), 'utf8')).not.toContain('will-change');
    }
  });

  it('keeps the renewal price-tag flight compositor-only', () => {
    const flight = readFileSync(join(root, 'src/components/garage/renewalPriceFlight.ts'), 'utf8');
    const builder = flight.slice(
      flight.indexOf('export const buildRenewalPriceTagKeyframes'),
      flight.indexOf('interface ActivePriceTagFlight'),
    );
    expect(builder).toContain('transform:');
    expect(builder).toContain('opacity:');
    expect(builder).not.toMatch(/\b(top|left|right|bottom|width|height|margin|padding|box-shadow|background)\s*:/);
    const paymentRequest = readFileSync(join(root, 'src/components/garage/GaragePaymentRequestForm.tsx'), 'utf8');
    expect(paymentRequest).not.toContain('renewal-arrow-track');
  });

  it('keeps the counter static and staggers IO-gated lists (owner rule: only the plate moves)', () => {
    const countCard = readFileSync(join(root, 'src/components/garage/dashboard/GarageActiveCountCard.tsx'), 'utf8');
    expect(countCard).not.toContain('animation');
    expect(countCard).toContain('inside-count-digits');
    const arrive = readFileSync(join(root, 'src/components/ui/Arrive.tsx'), 'utf8');
    expect(arrive).toContain('arrive-pending');
    expect(arrive).toContain('arrive-in');
    expect(arrive).toContain('IntersectionObserver');
    const subscribers = readFileSync(join(root, 'src/components/garage/SubscribersView.tsx'), 'utf8');
    expect(subscribers).toContain('screen-slide'); // G3: subpages slide up, not fade
    expect(subscribers).toContain('<Arrive');
    expect(subscribers).toMatch(/Math\.min\(index,\s*8\)\s*\*\s*35/);
  });
});
