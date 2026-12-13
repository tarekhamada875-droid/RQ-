import { describe, it, expect } from 'vitest';
import { viewFromHash } from '../hooks/useGarageApp';

/**
 * Hash routing regression tests.
 *
 * The invite views were removed by owner decision (2026-12-13). Unknown
 * hashes must map to null so they never clobber the active view.
 */
describe('viewFromHash mapping', () => {
  it('maps admin hashes to the admin login view', () => {
    expect(viewFromHash('#/admin')).toBe('admin_login');
    expect(viewFromHash('#admin')).toBe('admin_login');
    expect(viewFromHash('#/admin_login')).toBe('admin_login');
  });

  it('returns null for unrelated hashes and empty input (no view clobber)', () => {
    expect(viewFromHash('')).toBe(null);
    expect(viewFromHash('#/somewhere-else')).toBe(null);
    expect(viewFromHash('#')).toBe(null);
  });

  it('maps the removed invite hashes to null (feature retired)', () => {
    expect(viewFromHash('#/invite?ref=abc')).toBe(null);
    expect(viewFromHash('#/invite-status')).toBe(null);
    expect(viewFromHash('#/INVITE?ref=abc')).toBe(null);
  });
});
