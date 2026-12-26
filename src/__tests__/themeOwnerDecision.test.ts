import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Owner decision 2026-12-13 — theme contract:
 *
 * 1. Dark mode is an admin/delegate opt-in only; the garage dashboard is
 *    always light (it works with numbers and money).
 * 2. The app NEVER follows the device's prefers-color-scheme. The saved
 *    choice is the only input; without one the app is light.
 *
 * This test pins the source so a future session cannot silently re-couple
 * the theme to the OS or darken the garage view.
 */
const root = process.cwd();
const themeContext = readFileSync(join(root, 'src', 'utils', 'ThemeContext.tsx'), 'utf8');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');
const appTsx = readFileSync(join(root, 'src', 'App.tsx'), 'utf8');

describe('theme owner decision (2026-12-13)', () => {
  it('never reads the device color scheme — saved choice only, light default', () => {
    const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code(themeContext)).not.toContain('matchMedia');
    expect(code(themeContext)).not.toContain('prefers-color-scheme');
    expect(code(indexHtml)).not.toContain('prefers-color-scheme');
    // The storage key itself is pinned to 'theme' in the canonical catalog
    // (remainingStorageKeysContract.test.ts); this line pins the decision:
    // saved choice only, light default.
    expect(themeContext).toContain("localStorage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light'");
  });

  it('keeps the garage dashboard force-light regardless of any saved theme', () => {
    expect(appTsx).toContain("forceLight(view === 'garage')");
  });

  it('keeps the dark/light opt-in alive for admin and delegate surfaces', () => {
    const modal = readFileSync(join(root, 'src', 'components', 'modals', 'AppearanceSettingsModal.tsx'), 'utf8');
    expect(modal).toContain('toggleTheme');
    const delegate = readFileSync(join(root, 'src', 'components', 'delegate', 'DelegateDashboardView.tsx'), 'utf8');
    expect(delegate).toContain('toggleTheme');
  });
});
