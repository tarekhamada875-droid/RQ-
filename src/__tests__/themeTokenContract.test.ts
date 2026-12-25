import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const canonicalPath = join(root, 'shared/domain/theme.ts');
const consumerPaths = [
  'src/App.tsx',
  'src/components/admin/AdminDashboard.tsx',
  'src/components/garage/GarageDashboardView.tsx',
  'src/components/modals/AppearanceSettingsModal.tsx',
  'src/services/adminSystemConfigService.ts',
  'server/systemConfigCache.ts',
];

describe('default accent theme token contract', () => {
  it('has one canonical shared default accent', () => {
    expect(existsSync(canonicalPath)).toBe(true);
    if (!existsSync(canonicalPath)) return;
    const canonical = readFileSync(canonicalPath, 'utf8');
    expect(canonical).toContain("export const DEFAULT_ACCENT_COLOR = '#16A34A';");
  });

  it('uses the shared default for client and Worker fallbacks', () => {
    for (const path of consumerPaths) {
      const source = readFileSync(join(root, path), 'utf8');
      expect(source, path).toContain('DEFAULT_ACCENT_COLOR');
      expect(source, path).not.toMatch(/#16a34a/i);
    }
  });
});
