import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useGarageSession, isPublicSessionView } from '../hooks/useGarageSession';
import { claimEntitySession } from '../services/authService';

/**
 * PR O5 — regression test for the invite-link → PIN page bug.
 *
 * Root cause: the session coordinator treated `view === 'invite'` as a
 * protected view with no role, ran the full coordinator, and its no-role
 * branch called `setView('login')` — async, AFTER the hash handler had set
 * view='invite'. Every `#/invite?ref=…` link landed on the PIN page on
 * every device. Invite views are PUBLIC: the coordinator must never run for
 * them and must never clobber the view.
 */
vi.mock('../services/deviceSession', () => ({
  ensureDeviceSession: vi.fn(async () => ({ uid: 'device-user-1' })),
  getDeviceSessionUser: vi.fn(() => null),
  getStoredSessionToken: vi.fn(() => 'test-token'),
  setRoleSessionToken: vi.fn(),
  clearDeviceSession: vi.fn(),
}));

vi.mock('../services/authService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/authService')>();
  return {
    ...actual,
    getCanonicalSessionId: vi.fn(() => 'session-1'),
    claimEntitySession: vi.fn(async () => ({})),
    releaseEntitySession: vi.fn(async () => ({})),
    refreshEntitySession: vi.fn(async () => ({})),
  };
});

function makeProps(overrides: { view?: string; garage?: any } = {}) {
  return {
    view: overrides.view ?? 'login',
    setView: vi.fn(),
    garage: overrides.garage ?? null,
    setGarage: vi.fn(),
    delegate: null,
    setDelegate: vi.fn(),
    showToast: vi.fn(),
  };
}

describe('PR O5 — session coordinator must not clobber public invite views', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('isPublicSessionView: login, admin_login, invite, invite_status are public', () => {
    expect(isPublicSessionView('login')).toBe(true);
    expect(isPublicSessionView('admin_login')).toBe(true);
    expect(isPublicSessionView('invite')).toBe(true);
    expect(isPublicSessionView('invite_status')).toBe(true);
  });

  it('isPublicSessionView: protected views are not public', () => {
    expect(isPublicSessionView('garage')).toBe(false);
    expect(isPublicSessionView('delegate_dashboard')).toBe(false);
    expect(isPublicSessionView('admin_dashboard')).toBe(false);
    expect(isPublicSessionView('admin_garage_details')).toBe(false);
  });

  it('view="invite": coordinator never runs, setView is never called, view survives', async () => {
    const props = makeProps({ view: 'invite' });
    renderHook(() => useGarageSession(props));

    await waitFor(() => {
      // auth bootstrap settled
      expect(props.showToast).toBeDefined();
    });
    // Let every pending microtask/effect settle
    await new Promise(r => setTimeout(r, 50));

    expect(props.setView).not.toHaveBeenCalled();
    expect(claimEntitySession).not.toHaveBeenCalled();
  });

  it('view="invite_status": coordinator never runs, setView is never called', async () => {
    const props = makeProps({ view: 'invite_status' });
    renderHook(() => useGarageSession(props));

    await new Promise(r => setTimeout(r, 50));

    expect(props.setView).not.toHaveBeenCalled();
    expect(claimEntitySession).not.toHaveBeenCalled();
  });

  it('CONTROL — view="garage" with no stored garage still bounces to login (existing behavior preserved)', async () => {
    const props = makeProps({ view: 'garage', garage: null });
    renderHook(() => useGarageSession(props));

    await waitFor(() => {
      expect(props.setView).toHaveBeenCalledWith('login');
    });
  });
});
