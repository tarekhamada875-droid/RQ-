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
      'src/components/modals/CheckOutModal.tsx',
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

  it('removes the pre-React diffuse shadows from index.html splash elements', () => {
    // The SW update toast and the unsupported-browser card used large diffuse
    // box-shadows; the plan replaces them with solid surfaces (+ 1px border).
    expect(indexHtml).not.toContain('0 8px 24px');
    expect(indexHtml).not.toContain('0 10px 25px');
  });

  it('renders live-updating numbers with tabular-nums', () => {
    const expected = [
      'src/components/ui/FlipNumber.tsx',                                  // cars-inside counter
      'src/components/garage/dashboard/GarageSubscriptionCard.tsx',        // credit balance
      'src/components/modals/CheckOutModal.tsx',                           // live cost + elapsed timer
      'src/components/garage/RegistrationCard.tsx',                        // plate digits
      'src/components/ui/EgyptianPlate.tsx',                               // plate digits everywhere
    ];
    for (const rel of expected) {
      const content = readFileSync(join(root, rel), 'utf8');
      expect(content).toContain('tabular-nums');
    }
  });

  it('keeps the tactile press on the high-frequency controls', () => {
    const registrationCard = readFileSync(join(root, 'src/components/garage/RegistrationCard.tsx'), 'utf8');
    // ساعة + مبيت rate buttons and the red checkout button.
    expect(registrationCard.match(/tactile-press/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    const keyboard = readFileSync(join(root, 'src/components/garage/LicensePlateKeyboard.tsx'), 'utf8');
    expect(keyboard).toContain('tactile-press');
  });

  it('removed every color/all-property transition utility from components', () => {
    const offenders = tsxSources
      .filter(({ content }) => /transition-(all|colors)/.test(content))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });
});
