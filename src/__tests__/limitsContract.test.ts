import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const checkoutReceipt = readFileSync(join(process.cwd(), 'src/components/garage/CheckoutReceipt.tsx'), 'utf8');
const numbersSettings = readFileSync(join(process.cwd(), 'src/components/admin/AdminNumbersSettingsView.tsx'), 'utf8');
const businessRules = readFileSync(join(process.cwd(), 'src/utils/businessRules.ts'), 'utf8');

describe('business limits contract', () => {
  it('imports limits from the canonical shared module', () => {
    expect(checkoutReceipt).toContain("from '../../../shared/domain/limits'");
    expect(numbersSettings).toContain("from '../../../shared/domain/limits'");
    expect(businessRules).toContain("from '../../shared/domain/limits'");
  });

  it('removes the duplicated client limits mirror', () => {
    expect(existsSync(join(process.cwd(), 'src/utils/limits.ts'))).toBe(false);
  });
});
