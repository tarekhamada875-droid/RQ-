import { describe, it, expect } from 'vitest';
import { viewFromHash } from '../hooks/useGarageApp';

/**
 * PR O4 — hash routing regression tests.
 *
 * Branch-order bug: `hash.startsWith('#/invite')` was checked BEFORE
 * `#/invite-status`, so the invite-STATUS link (`#/invite-status?ref=…`)
 * matched the invite branch and rendered the invite FORM (InviteLanding)
 * instead of the status page (InviteStatus). The status check must win.
 */
describe('PR O4 — viewFromHash branch order', () => {
  it('maps #/invite?ref=… to the invite form view', () => {
    expect(viewFromHash('#/invite?ref=f51064a78fdd423d9274')).toBe('invite');
  });

  it('maps #/invite-status?ref=… to the invite STATUS view — not the form', () => {
    expect(viewFromHash('#/invite-status?ref=f51064a78fdd423d9274')).toBe('invite_status');
  });

  it('maps #/invite-status (no query) to the invite STATUS view', () => {
    expect(viewFromHash('#/invite-status')).toBe('invite_status');
  });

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

  it('is case-insensitive (the hook lowercases the raw hash)', () => {
    expect(viewFromHash('#/INVITE?ref=abc')).toBe('invite');
    expect(viewFromHash('#/Invite-Status?ref=abc')).toBe('invite_status');
  });
});
