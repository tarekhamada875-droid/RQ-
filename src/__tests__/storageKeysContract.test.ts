import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const catalogPath = join(root, 'src/utils/storageKeys.ts');
const consumers = [
  ['src/services/deviceSession.ts', '../utils/storageKeys'],
  ['src/api/apiClient.ts', '../utils/storageKeys'],
  ['src/debug/debugRecorder.ts', '../utils/storageKeys'],
  ['src/hooks/useGarageSession/useLogoutFlow.ts', '../../utils/storageKeys'],
] as const;

describe('browser session storage key contract', () => {
  it('has a canonical catalog with unchanged key values', () => {
    expect(existsSync(catalogPath)).toBe(true);
    if (!existsSync(catalogPath)) return;
    const catalog = readFileSync(catalogPath, 'utf8');
    expect(catalog).toContain("DEVICE_SESSION_STORAGE_KEY = 'rq_device_session'");
    expect(catalog).toContain("CANONICAL_SESSION_ID_STORAGE_KEY = 'rq_canonical_session_id'");
    expect(catalog).toContain("LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY = 'rq_garage_device_id'");
    expect(catalog).toContain("LEGACY_APP_SESSION_ID_STORAGE_KEY = 'app_session_id'");
  });

  it('uses the catalog at every repeated session-key consumer', () => {
    for (const [path, importPath] of consumers) {
      const source = readFileSync(join(root, path), 'utf8');
      expect(source, path).toContain(`from '${importPath}'`);
      expect(source, path).not.toMatch(/localStorage\.(getItem|setItem|removeItem)\('(?:rq_device_session|rq_canonical_session_id|rq_garage_device_id|app_session_id)'/);
    }
  });
});
