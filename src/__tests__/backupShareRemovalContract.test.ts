import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();

describe('backup share removal contract', () => {
  it('keeps WhatsApp and the PWA share target removed', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'public/manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(manifest).not.toHaveProperty('share_target');
    expect(existsSync(join(root, 'src/hooks/useBackupShareTarget.ts'))).toBe(false);

    for (const relative of [
      'src/components/garage/GarageDashboardView.tsx',
      'src/components/garage/GarageDashboardOverlays.tsx',
      'src/components/garage/dashboard/GarageBackupView.tsx'
    ]) {
      const source = readFileSync(join(root, relative), 'utf8');
      expect(source).not.toMatch(/useBackupShareTarget|launchQueue|pendingBackupFile|pendingFile|onPendingFileConsumed|navigator\.share|WhatsApp|whatsapp/);
    }
  });
});
