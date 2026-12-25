import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as storage from '../utils/storage';

const root = process.cwd();
const catalog = readFileSync(join(root, 'src/utils/storageKeys.ts'), 'utf8');
const consumers = [
  ['src/hooks/useGarageApp.ts', '../utils/storageKeys'],
  ['src/components/app/AppRoutes.tsx', '../../utils/storageKeys'],
  ['src/hooks/useGarageSession/sessionWatchdog.ts', '../../utils/storageKeys'],
  ['src/hooks/useGarageSession/index.ts', '../../utils/storageKeys'],
] as const;

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('saved entity storage key contract', () => {
  it('adds entity keys to the catalog without renaming them', () => {
    expect(catalog).toContain("APP_GARAGE_STORAGE_KEY = 'app_garage'");
    expect(catalog).toContain("APP_DELEGATE_STORAGE_KEY = 'app_delegate'");
    expect(catalog).toContain("APP_SELECTED_GARAGE_DETAILS_STORAGE_KEY = 'app_selected_garage_details'");
    expect(catalog).toContain("APP_SELECTED_DELEGATE_DETAILS_STORAGE_KEY = 'app_selected_delegate_details'");
  });

  it('uses the catalog at every saved entity key consumer', () => {
    for (const [path, importPath] of consumers) {
      const source = readFileSync(join(root, path), 'utf8');
      expect(source, path).toContain(`from '${importPath}'`);
      expect(source, path).not.toMatch(/'(app_garage|app_delegate|app_selected_garage_details|app_selected_delegate_details)'/);
    }
  });

  it('provides a safe presence check for direct route reads', () => {
    const hasStorageValue = (storage as any).hasStorageValue as ((key: string) => boolean) | undefined;
    expect(typeof hasStorageValue).toBe('function');
    if (!hasStorageValue) return;

    localStorage.setItem('entity-test', '{}');
    expect(hasStorageValue('entity-test')).toBe(true);
    expect(hasStorageValue('missing-entity')).toBe(false);

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(hasStorageValue('entity-test')).toBe(false);
  });
});
