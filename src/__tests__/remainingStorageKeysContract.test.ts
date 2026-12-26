import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const catalog = readFileSync(join(root, 'src/utils/storageKeys.ts'), 'utf8');
const consumers = [
  ['src/utils/ThemeContext.tsx', './storageKeys'],
  ['src/components/garage/subscribers/useSubscriberForm.ts', '../../../utils/storageKeys'],
  ['src/offline/storageHealth.ts', '../utils/storageKeys'],
  ['src/offline/indexedDbStorage.ts', '../utils/storageKeys'],
] as const;

describe('theme, subscriber draft, and notebook storage key contract', () => {
  it('adds the remaining storage identifiers to the canonical catalog without renaming them', () => {
    expect(catalog).toContain("THEME_STORAGE_KEY = 'theme'");
    expect(catalog).toContain("SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY = 'sub_plate'");
    expect(catalog).toContain("SUBSCRIBER_DRAFT_NAME_STORAGE_KEY = 'sub_name'");
    expect(catalog).toContain("SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY = 'sub_phone'");
    expect(catalog).toContain("SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY = 'sub_show_modal'");
    expect(catalog).toContain("NOTEBOOK_EVER_BOOTSTRAP_FLAG = 'rq_notebook_ever_bootstrapped'");
    expect(catalog).toContain("NOTEBOOK_DB_NAME = 'rq_notebook'");
  });

  it('uses the catalog at every remaining storage identifier consumer', () => {
    for (const [path, importPath] of consumers) {
      const source = readFileSync(join(root, path), 'utf8');
      expect(source, path).toContain(`from '${importPath}'`);
      expect(source, path).not.toMatch(
        /'(theme|sub_plate|sub_name|sub_phone|sub_show_modal|rq_notebook_ever_bootstrapped|rq_notebook)'/,
      );
    }
  });
});
