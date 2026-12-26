import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  declaredSizesMatch,
  describeManifestInstallProblems,
  pngDimensions
} from '../../tools/release-smoke-contract';

/**
 * Unit tests for the PWA installability helpers used by the live
 * release smoke (owner rule 2026-12-26: install must always produce a
 * real app, never a shortcut). The helpers must report every violation
 * by name so a failing deploy log is diagnosable without a phone.
 */

const validManifest = {
  id: '/rq',
  name: 'RQ',
  short_name: 'RQ',
  description: 'نظام ذكى لإدارة جراجات السيارات فى مصر',
  dir: 'rtl',
  lang: 'ar',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#000000',
  theme_color: '#000000',
  prefer_related_applications: false,
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
  ]
};

/** Minimal 24-byte PNG header: signature + IHDR length/type/width/height. */
const pngHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

describe('describeManifestInstallProblems', () => {
  it('accepts the shipped manifest shape with zero problems', () => {
    expect(describeManifestInstallProblems(validManifest)).toEqual([]);
  });

  it('also accepts the real public/manifest.json', () => {
    const real = JSON.parse(readFileSync(join(process.cwd(), 'public', 'manifest.json'), 'utf8'));
    expect(describeManifestInstallProblems(real)).toEqual([]);
  });

  it('rejects non-object manifests', () => {
    expect(describeManifestInstallProblems(null)).toEqual(['manifest is not a JSON object']);
    expect(describeManifestInstallProblems([validManifest])).toEqual(['manifest is not a JSON object']);
    expect(describeManifestInstallProblems('manifest')).toEqual(['manifest is not a JSON object']);
  });

  it('reports missing identity and display fields by name', () => {
    const problems = describeManifestInstallProblems({
      ...validManifest,
      name: '',
      short_name: undefined,
      start_url: '/app/',
      scope: '/app/',
      id: '/wrong',
      display: 'browser'
    });
    expect(problems).toContain('name is missing or empty');
    expect(problems).toContain('short_name is missing or empty');
    expect(problems).toContain('start_url must be "/"');
    expect(problems).toContain('scope must be "/"');
    expect(problems).toContain('id must be "/rq" so the installed-app identity stays stable');
    expect(problems).toContain('display must be "standalone" (any other value makes Chrome fall back to a shortcut)');
  });

  it('reports wrong locale and promotion fields', () => {
    const problems = describeManifestInstallProblems({
      ...validManifest,
      dir: 'ltr',
      lang: 'en',
      prefer_related_applications: true,
      share_target: { action: '/share' }
    });
    expect(problems).toContain('dir/lang must be rtl/ar (Arabic-only product)');
    expect(problems).toContain('prefer_related_applications must be false');
    expect(problems).toContain('share_target must stay absent (removed at owner request in #1243)');
  });

  it('rejects an empty icon list', () => {
    const problems = describeManifestInstallProblems({ ...validManifest, icons: [] });
    expect(problems).toContain('icons must be a non-empty array');
  });

  it('rejects SVG manifest icons — the pre-#1164 shortcut trap', () => {
    const problems = describeManifestInstallProblems({
      ...validManifest,
      icons: [{ src: '/icon.svg', sizes: '512x512', type: 'image/svg+xml', purpose: 'any' }]
    });
    expect(problems.some((p) => p.includes('image/png'))).toBe(true);
    expect(problems.some((p) => p.includes('192x192'))).toBe(true);
    expect(problems.some((p) => p.includes('maskable'))).toBe(true);
  });

  it('rejects relative icon paths and malformed sizes', () => {
    const problems = describeManifestInstallProblems({
      ...validManifest,
      icons: [{ src: 'icons/icon-192.png', sizes: 'big', type: 'image/png', purpose: 'any' }]
    });
    expect(problems.some((p) => p.includes('icons[0].src'))).toBe(true);
    expect(problems.some((p) => p.includes('icons[0].sizes'))).toBe(true);
    expect(problems.some((p) => p.includes('512x512'))).toBe(true);
  });

  it('does not count a maskable-only icon toward the purpose-any minimums', () => {
    const problems = describeManifestInstallProblems({
      ...validManifest,
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ]
    });
    expect(problems).toContain('a purpose-any 512x512 PNG icon is required (WebAPK minting / splash)');
  });
});

describe('pngDimensions', () => {
  it('reads the real shipped icon dimensions', () => {
    const bytes = readFileSync(join(process.cwd(), 'public', 'icons', 'icon-192.png'));
    expect(pngDimensions(new Uint8Array(bytes))).toEqual({ width: 192, height: 192 });
  });

  it('reads dimensions from a synthetic header', () => {
    expect(pngDimensions(pngHeader(300, 400))).toEqual({ width: 300, height: 400 });
  });

  it('returns null for non-PNG bytes (SPA-fallback HTML saved as .png)', () => {
    const html = new TextEncoder().encode('<!doctype html><html><body>404</body></html>');
    expect(pngDimensions(html)).toBeNull();
  });

  it('returns null for truncated or wrong-chunk input', () => {
    expect(pngDimensions(pngHeader(512, 512).slice(0, 20))).toBeNull();
    const wrongChunk = pngHeader(512, 512);
    wrongChunk.set([0x74, 0x45, 0x58, 0x74], 12); // tEXt instead of IHDR
    expect(pngDimensions(wrongChunk)).toBeNull();
  });
});

describe('declaredSizesMatch', () => {
  it('matches a single declared size', () => {
    expect(declaredSizesMatch('192x192', { width: 192, height: 192 })).toBe(true);
  });

  it('matches one size in a multi-size declaration', () => {
    expect(declaredSizesMatch('512x512 1024x1024', { width: 512, height: 512 })).toBe(true);
  });

  it('rejects mismatched dimensions', () => {
    expect(declaredSizesMatch('512x512', { width: 192, height: 192 })).toBe(false);
    expect(declaredSizesMatch('192x192', { width: 192, height: 511 })).toBe(false);
  });
});
