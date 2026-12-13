import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Offline guide contract (owner perf plan 2026-12-01, Part 3).
 *
 * The offline screen is a zero-dependency visual guide for users who cannot
 * read: a 2017–2020 Android phone demonstrates pulling down the quick-
 * settings shade and tapping the mobile-data tile, which turns green with a
 * ✓ badge and the 4G ✕ flips to ✓. Rules pinned here:
 *   1. Copy is minimal — the bold title, one short reason line, and the pill.
 *   2. Always high-contrast LIGHT mode regardless of app theme.
 *   3. Pure inline SVG + CSS — no external animation library.
 *   4. Phone stage is fixed-size with contain: strict.
 *   5. will-change exists on EXACTLY the 4 active guide elements.
 *   6. The green state is #22c55e; the loop holds it ~1.8s (62.5% of 4.8s).
 *   7. The pre-React splash in index.html mirrors the component markup and
 *      the CSS — the offline-* class inventories must stay identical.
 */
const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), 'utf8');

const offlineView = read('src/components/layout/OfflineView.tsx');
const indexCss = read('src/index.css');
const indexHtml = read('index.html');
const packageJson = JSON.parse(read('package.json'));

// The offline-guide CSS section is everything from its banner comment to EOF.
const guideStart = indexCss.indexOf('/* ── Offline guide');
const guideCss = indexCss.slice(guideStart);
// Comments stripped — prose may legitimately mention theme words.
const guideCssRules = guideCss.replace(/\/\*[\s\S]*?\*\//g, '');
// @keyframes / animation names that are NOT element classes.
const KEYFRAME_ONLY = new Set([
  'offline-chevron-bob', 'offline-shade-move', 'offline-finger-move',
  'offline-data-tap', 'offline-data-on', 'offline-badge-in', 'offline-pulse',
]);

const OFFLINE_CLASSES = [
  'offline-guide-root', 'offline-guide-title', 'offline-guide-sub', 'offline-status-pill', 'offline-status-dot',
  'offline-phone-stage', 'offline-phone', 'offline-speaker', 'offline-screen',
  'offline-statusbar', 'offline-status-time', 'offline-status-right',
  'offline-signal-text', 'offline-signal-x', 'offline-signal-check', 'offline-status-batt',
  'offline-app-ph', 'offline-app-chip', 'offline-chevrons', 'offline-chevron',
  'offline-shade', 'offline-shade-handle', 'offline-shade-grid', 'offline-qs',
  'offline-qs-btn', 'offline-qs-data-btn', 'offline-data-badge', 'offline-qs-label',
  'offline-brightness', 'offline-brightness-track', 'offline-brightness-fill',
  'offline-finger', 'offline-nav',
];

describe('offline guide contract (owner perf plan 2026-12-01)', () => {
  it('shows the bold title, one short reason line, and the waiting status pill', () => {
    expect(offlineView).toContain('افتح بيانات الهاتف');
    expect(offlineView).toContain('في انتظار تشغيل الإنترنت...');
    expect(offlineView).toContain('انقطع الاتصال بالإنترنت');
    expect(indexHtml).toContain('انقطع الاتصال بالإنترنت');
    // The old text-heavy layout is gone (no subtitle paragraphs).
    expect(offlineView).not.toContain('البرنامج بيشتغل بالنت بس');
    expect(offlineView).not.toContain('جاري فحص الاتصال بالشبكة');
    expect(indexHtml).toContain('افتح بيانات الهاتف');
    expect(indexHtml).toContain('في انتظار تشغيل الإنترنت...');
    expect(indexHtml).not.toContain('البرنامج بيشتغل بالنت بس');
  });

  it('is always high-contrast light mode regardless of the app theme', () => {
    // Hard-coded light hex values; no dark: variants, no dark-night-grid.
    expect(guideCssRules).toContain('#f1f5f9');
    expect(guideCssRules).toContain('#ffffff');
    expect(guideCssRules).not.toMatch(/\.dark|dark:/);
    expect(offlineView).not.toContain('dark-night-grid');
    expect(offlineView).not.toMatch(/dark:/);
    expect(indexCss).not.toContain('dark-night-grid');
  });

  it('uses zero-dependency inline SVG + CSS — no animation libraries', () => {
    const allDeps = { ...packageJson.dependencies, ...packageJson.devDependencies };
    for (const lib of ['lottie', 'framer-motion', 'react-spring', 'motion', 'gsap', 'animejs']) {
      expect(Object.keys(allDeps).some((k) => k.includes(lib))).toBe(false);
    }
    expect(offlineView).toContain('<svg');
    expect(offlineView).not.toContain('lucide-react');
  });

  it('keeps the phone stage fixed-size with contain: strict', () => {
    expect(guideCss).toMatch(/\.offline-phone-stage\s*\{[^}]*width:\s*248px/);
    expect(guideCss).toMatch(/\.offline-phone-stage\s*\{[^}]*height:\s*500px/);
    expect(guideCss).toMatch(/\.offline-phone-stage\s*\{[^}]*contain:\s*strict/);
  });

  it('limits will-change to exactly the 4 active guide elements', () => {
    const willChange = guideCss.match(/will-change:/g) ?? [];
    expect(willChange).toHaveLength(4);
    for (const el of ['.offline-chevrons', '.offline-shade', '.offline-finger', '.offline-qs-data-btn']) {
      expect(guideCss).toMatch(new RegExp(el.replace(/-/g, '\\-') + '[^}]*will-change:'));
    }
  });

  it('animates only GPU-composited properties (the green flip is a state change)', () => {
    const keyframes = guideCss.match(/@keyframes offline-[a-z-]+\s*\{[\s\S]*?\n\}/g) ?? [];
    expect(keyframes.length).toBeGreaterThanOrEqual(9);
    for (const block of keyframes) {
      expect(block).not.toMatch(/\b(top|left|right|bottom|width|height|margin|padding|box-shadow)\b/);
    }
    // The mobile-data green is #22c55e and flips at 62.5% of the 4.8s loop
    // (t=3.0s) — held green to the end = exactly the 1.8s the plan asked for.
    expect(guideCss).toContain('#22c55e');
    expect(guideCss).toMatch(/@keyframes offline-data-on\s*\{[\s\S]*?62\.5%,\s*100%/);
  });

  it('mirrors the component markup in the pre-React splash with the same classes', () => {
    const extract = (text: string) => new Set(text.match(/offline-[a-z-]+/g) ?? []);
    const component = extract(offlineView);
    const splash = extract(indexHtml);
    const cssSelectors = new Set(
      [...extract(guideCss)].filter((cls) => !KEYFRAME_ONLY.has(cls)),
    );
    for (const cls of OFFLINE_CLASSES) {
      expect(component.has(cls), `component missing ${cls}`).toBe(true);
      expect(splash.has(cls), `splash missing ${cls}`).toBe(true);
    }
    // No offline-* class exists in one file but not the other (sync guard).
    for (const cls of component) expect(cssSelectors.has(cls), `css missing ${cls}`).toBe(true);
    for (const cls of cssSelectors) expect(component.has(cls), `component missing ${cls}`).toBe(true);
  });

  it('keeps the pre-React splash free of diffuse shadows', () => {
    expect(indexHtml).not.toContain('box-shadow');
  });

  it('plays the loop unconditionally — no prefers-reduced-motion gate in either copy (owner decision 2026-12-13)', () => {
    expect(guideCss.replace(/\/\*[\s\S]*?\*\//g, '')).not.toContain('prefers-reduced-motion');
    expect(indexHtml).not.toContain('@media (prefers-reduced-motion');
  });
});
