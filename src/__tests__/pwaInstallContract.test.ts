import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  describeManifestInstallProblems,
  pngDimensions
} from '../../tools/release-smoke-contract';

/**
 * PWA install contract (PERMANENT OWNER RULE, 2026-12-26).
 *
 * The owner demanded: "fix it for ever — I don't want it to happen again
 * under any circumstances." Chrome installing only a shortcut (icon with
 * the Chrome badge) instead of a real standalone app has happened twice:
 *
 *   1. Before #1164 the manifest shipped SVG-only icons — WebAPK minting
 *      downloads and rasterizes icons server-side and rejects/ignores SVG,
 *      so the installability check failed on every device.
 *   2. Until 2026-12-17 the SW precache included manifest.json and served
 *      it cache-first, so any device still running an old worker kept
 *      feeding Chrome the ANCIENT manifest no matter what was deployed —
 *      the installability check was frozen in the past (see the REVERSED
 *      2026-11-20 decision comment in vite.config.ts).
 *
 * This test locks out all three failure classes so the shortcut trap can
 * never merge again:
 *   A. A broken manifest — the real public/manifest.json must pass the
 *      full Chrome installability checklist (PNG-only icons, 192+512
 *      any-purpose, maskable present, standalone display, pinned identity,
 *      no share_target). Icon files on disk must be real PNGs whose IHDR
 *      dimensions match the declared sizes (an SPA-fallback HTML file
 *      renamed .png is caught here, not on a phone).
 *   B. A stale manifest reaching Chrome — manifest.json must never enter
 *      the SW precache, and the network-first runtime route must exist.
 *   C. Missing install wiring — index.html must link the manifest,
 *      register /sw.js, and keep the beforeinstallprompt in-app install
 *      path (a tap there always triggers the real install flow).
 */

const manifestPath = join(process.cwd(), 'public', 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
const viteConfig = readFileSync(join(process.cwd(), 'vite.config.ts'), 'utf8');
const agents = readFileSync(join(process.cwd(), 'AGENTS.md'), 'utf8');

describe('PWA install contract (permanent owner rule, 2026-12-26)', () => {
  it('manifest passes the full Chrome installability checklist', () => {
    expect(describeManifestInstallProblems(manifest)).toEqual([]);
  });

  it('every manifest icon on disk is a real PNG at its declared dimensions', () => {
    for (const icon of manifest.icons) {
      const bytes = readFileSync(join(process.cwd(), 'public', icon.src.replace(/^\//, '')));
      const dimensions = pngDimensions(new Uint8Array(bytes));
      expect(dimensions, `${icon.src} is not a real PNG`).not.toBeNull();
      expect(
        `${dimensions?.width}x${dimensions?.height}`,
        `${icon.src} dimensions do not match its declared size ${icon.sizes}`
      ).toBe(icon.sizes);
    }
  });

  it('index.html links the manifest and registers the service worker', () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.json"');
    expect(html).toContain("navigator.serviceWorker.register('/sw.js'");
  });

  it('index.html keeps the in-app install path (beforeinstallprompt)', () => {
    // The in-app toast calls prompt() on the captured event — a tap there
    // always goes through Chrome's real install flow, never a shortcut.
    expect(html).toContain("addEventListener('beforeinstallprompt'");
  });

  it('the SW never precaches the manifest and always revalidates it from the network', () => {
    // B: the 2026-12-17 trap. The plugin must not generate its own manifest
    // (we own public/manifest.json), the precache glob must not pick up
    // JSON, and the manifest must be served network-first at runtime.
    expect(viteConfig).toContain('manifest: false');

    const globLine = viteConfig.match(/globPatterns:\s*\[[^\]]*\]/)?.[0] ?? '';
    expect(globLine).not.toContain('json');
    expect(globLine).toContain('png');

    expect(viteConfig).toContain('urlPattern: /\\/manifest\\.json$/i');
    expect(viteConfig).toContain("handler: 'NetworkFirst'");
  });

  it('the update handoff stays prompt-based so the fixed worker is one tap away', () => {
    // skipWaiting:false is the owner's no-mid-session-refresh rule
    // (2026-11-18). It is also why stale workers persisted: the waiting
    // fixed worker activates only on reopen or via the update toast. If
    // this ever changes, change it knowingly — it touches BOTH contracts.
    expect(viteConfig).toMatch(/registerType:\s*'prompt'/);
    expect(viteConfig).toContain('skipWaiting: false');
  });

  it('the permanent rule is recorded in AGENTS.md', () => {
    expect(agents).toContain('Install must always produce a real app, never a shortcut');
  });
});
