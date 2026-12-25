import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const catalog = readFileSync(join(root, 'src/utils/storageKeys.ts'), 'utf8');
const consumers = [
  ['src/hooks/useGarageApp.ts', '../utils/storageKeys'],
  ['src/hooks/useSystemConfig.ts', '../utils/storageKeys'],
  ['src/hooks/useAdminGarageLists.ts', '../utils/storageKeys'],
  ['src/components/layout/ErrorBoundary.tsx', '../../utils/storageKeys'],
] as const;

describe('app navigation and cache storage key contract', () => {
  it('adds the app keys to the canonical catalog without renaming them', () => {
    expect(catalog).toContain("APP_VERSION_STORAGE_KEY = 'app_version'");
    expect(catalog).toContain("APP_VIEW_STORAGE_KEY = 'app_view'");
    expect(catalog).toContain("APP_SYSTEM_CONFIG_CACHE_KEY = 'app_system_config'");
    expect(catalog).toContain("APP_ADMIN_TAB_STORAGE_KEY = 'app_admin_tab'");
  });

  it('uses the catalog at every app navigation/cache key consumer', () => {
    for (const [path, importPath] of consumers) {
      const source = readFileSync(join(root, path), 'utf8');
      expect(source, path).toContain(`from '${importPath}'`);
      expect(source, path).not.toMatch(/'(app_view|app_version|app_system_config|app_admin_tab)'/);
    }
  });
});
