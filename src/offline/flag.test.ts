/**
 * Flag tests (Phase 4b, the flip): default ON, kill switch via '0', and the
 * prepaid-only scope gate (subscription garages never go local-first).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { isLocalFirstEnabled, isPrepaidGarage, setLocalFirstEnabled } from './flag';

describe('local-first flag', () => {
  beforeEach(() => {
    localStorage.removeItem('rq_local_first');
  });

  it('defaults ON when nothing is stored', () => {
    expect(isLocalFirstEnabled()).toBe(true);
  });

  it('kill switch forces OFF; clearing returns to ON', () => {
    setLocalFirstEnabled(false);
    expect(localStorage.getItem('rq_local_first')).toBe('0');
    expect(isLocalFirstEnabled()).toBe(false);

    setLocalFirstEnabled(true);
    expect(localStorage.getItem('rq_local_first')).toBeNull();
    expect(isLocalFirstEnabled()).toBe(true);
  });
});

describe('isPrepaidGarage', () => {
  it('accepts prepaid billing or any credit number, including zero', () => {
    expect(isPrepaidGarage({ billingModel: 'prepaid_credits', credits: 5 })).toBe(true);
    expect(isPrepaidGarage({ billingModel: 'subscription', credits: 0 })).toBe(true);
    expect(isPrepaidGarage({ billingModel: 'subscription', credits: undefined })).toBe(false);
    expect(isPrepaidGarage(null)).toBe(false);
  });
});
