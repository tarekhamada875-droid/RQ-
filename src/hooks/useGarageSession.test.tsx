import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenerTracker } from '../utils/listenerTracker';
import { SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY } from '../utils/storageKeys';

const sessionMocks = vi.hoisted(() => ({
  deviceUser: null as { uid: string } | null,
  ensureDeviceSession: vi.fn(),
  clearDeviceSession: vi.fn(),
  getCanonicalSessionId: vi.fn(),
  claimEntitySession: vi.fn(),
  releaseEntitySession: vi.fn(),
  refreshEntitySession: vi.fn(),
}));

vi.mock('../services/deviceSession', () => ({
  getDeviceSessionUser: () => sessionMocks.deviceUser,
  getStoredSessionToken: () => 'test-session-token',
  ensureDeviceSession: sessionMocks.ensureDeviceSession,
  setRoleSessionToken: vi.fn(),
  clearDeviceSession: sessionMocks.clearDeviceSession,
  getCanonicalSessionId: sessionMocks.getCanonicalSessionId,
}));

vi.mock('../utils/authDiagnosticLogger', () => ({ logDiagnostic: vi.fn() }));

vi.mock('../services/authService', () => ({
  authService: {},
  getCanonicalSessionId: sessionMocks.getCanonicalSessionId,
  claimEntitySession: sessionMocks.claimEntitySession,
  releaseEntitySession: sessionMocks.releaseEntitySession,
  refreshEntitySession: sessionMocks.refreshEntitySession,
}));

import { useGarageSession } from './useGarageSession';

const createProps = () => ({
  view: 'garage',
  setView: vi.fn(),
  garage: { id: 'garage-1' } as any,
  setGarage: vi.fn(),
  delegate: null,
  setDelegate: vi.fn(),
  showToast: vi.fn(),
});


beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  listenerTracker.reset();
  sessionMocks.deviceUser = { uid: 'garage-owner' };
  sessionMocks.ensureDeviceSession.mockResolvedValue({ uid: 'garage-owner' });
  sessionMocks.getCanonicalSessionId.mockReturnValue('session-lifecycle-test');
  sessionMocks.claimEntitySession.mockResolvedValue(undefined);
  sessionMocks.releaseEntitySession.mockResolvedValue(undefined);
  sessionMocks.refreshEntitySession.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  listenerTracker.reset();
  vi.restoreAllMocks();
});

describe('useGarageSession listener lifecycle', () => {
  it.each([
    ['malformed JSON', '{invalid-json'],
    ['an object without an ID', JSON.stringify({ name: 'stale garage' })],
    ['a JSON primitive', JSON.stringify('stale garage')],
  ])('returns to login instead of waiting for %s in persisted garage data', async (_label, savedValue) => {
    localStorage.setItem('app_garage', savedValue);
    const props = { ...createProps(), garage: null };

    const hook = renderHook(() => useGarageSession(props));

    await waitFor(() => expect(props.setView).toHaveBeenCalledWith('login'));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));
    expect(localStorage.getItem('app_garage')).toBeNull();
    expect(sessionMocks.claimEntitySession).not.toHaveBeenCalled();

    hook.unmount();
  });


  it('does not unlock a protected view when the initial session claim fails', async () => {
    const props = createProps();
    sessionMocks.claimEntitySession.mockRejectedValueOnce(
      Object.assign(new Error('SERVER_UNAVAILABLE'), { code: 'SERVER_UNAVAILABLE' })
    );

    const hook = renderHook(() => useGarageSession(props));

    await waitFor(() => expect(props.setView).toHaveBeenCalledWith('login'));
    expect(hook.result.current.isSessionReady).toBe(false);
    expect(props.showToast).toHaveBeenCalledWith(
      'تعذر تهيئة الجلسة. يرجى تسجيل الدخول مرة أخرى',
      'error'
    );
    expect(sessionMocks.releaseEntitySession).toHaveBeenCalledWith({
      role: 'garage',
      entityId: 'garage-1',
      sessionId: 'session-lifecycle-test',
      uid: 'garage-owner'
    });
    expect(sessionMocks.refreshEntitySession).not.toHaveBeenCalled();

    hook.unmount();
  });

  it('does not log out a garage when connection fails while the browser reports online', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
    const props = createProps();
    sessionMocks.claimEntitySession.mockRejectedValue(Object.assign(new Error('SESSION_SERVER_UNAVAILABLE'), { code: 'NETWORK_ERROR' }));

    const hook = renderHook(() => useGarageSession(props));

    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));
    expect(props.setView).not.toHaveBeenCalledWith('login');
    expect(sessionMocks.releaseEntitySession).not.toHaveBeenCalled();
    expect(props.setGarage).not.toHaveBeenCalledWith(null);

    hook.unmount();
  });

  it.each([
    { role: 'garage', view: 'garage', garage: { id: 'garage-1' }, delegate: null },
    { role: 'delegate', view: 'delegate_dashboard', garage: null, delegate: { id: 'delegate-1' } },
    { role: 'admin', view: 'admin_dashboard', garage: null, delegate: null },
  ])('never logs out $role while offline when the session claim fails', async ({ view, garage, delegate }) => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    const props = { ...createProps(), view, garage: garage as any, delegate: delegate as any };
    sessionMocks.claimEntitySession.mockRejectedValue(new Error('SESSION_SERVER_UNAVAILABLE'));

    const hook = renderHook(() => useGarageSession(props));

    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));
    expect(props.setView).not.toHaveBeenCalledWith('login');
    expect(props.setGarage).not.toHaveBeenCalledWith(null);
    expect(props.setDelegate).not.toHaveBeenCalledWith(null);
    expect(sessionMocks.releaseEntitySession).not.toHaveBeenCalled();
    expect(props.showToast).not.toHaveBeenCalledWith(
      'تعذر تهيئة الجلسة. يرجى تسجيل الدخول مرة أخرى',
      'error'
    );

    hook.unmount();
  });

  it('does not deliberately log out a garage while offline', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    const props = createProps();
    const hook = renderHook(() => useGarageSession(props));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));

    await act(async () => {
      await hook.result.current.handleLogout();
    });

    expect(props.setView).not.toHaveBeenCalledWith('login');
    expect(props.setGarage).not.toHaveBeenCalledWith(null);
    expect(sessionMocks.releaseEntitySession).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('retries the deferred offline claim when the connection returns', async () => {
    const onLineSpy = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    const props = createProps();
    sessionMocks.claimEntitySession.mockRejectedValueOnce(new Error('SESSION_SERVER_UNAVAILABLE'));

    const hook = renderHook(() => useGarageSession(props));

    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));
    expect(sessionMocks.claimEntitySession).toHaveBeenCalledTimes(1);

    onLineSpy.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(sessionMocks.claimEntitySession).toHaveBeenCalledTimes(2));
    expect(props.setView).not.toHaveBeenCalledWith('login');

    hook.unmount();
  });

  it('Audit F-4: attaches no listeners — session state is server-heartbeat only', async () => {
    const hook = renderHook(() => useGarageSession(createProps()));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));
    expect(listenerTracker.getActiveListenerCount()).toBe(0);
    hook.unmount();
  });

  it('logs out promptly when the heartbeat confirms the session was revoked', async () => {
    const props = createProps();
    sessionMocks.refreshEntitySession.mockResolvedValue(false);
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');

    const hook = renderHook(() => useGarageSession(props));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));

    const heartbeat = intervalSpy.mock.calls.find(([, delay]) => delay === 60 * 60 * 1000)?.[0] as
      (() => Promise<void>) | undefined;
    expect(heartbeat).toBeDefined();

    await act(async () => {
      await heartbeat?.();
    });

    await waitFor(() => expect(props.setView).toHaveBeenCalledWith('login'));
    expect(props.showToast).toHaveBeenCalledWith('تم تسجيل خروجك من جهاز آخر', 'error');
    expect(sessionMocks.clearDeviceSession).not.toHaveBeenCalled();

    hook.unmount();
    intervalSpy.mockRestore();
  });

  it('does not install timers or listeners if unmounted while the session claim is pending', async () => {
    let resolveClaim!: () => void;
    const pendingClaim = new Promise<void>((resolve) => {
      resolveClaim = resolve;
    });
    sessionMocks.claimEntitySession.mockReturnValue(pendingClaim);

    const hook = renderHook(() => useGarageSession(createProps()));
    await waitFor(() => expect(sessionMocks.claimEntitySession).toHaveBeenCalledOnce());
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const documentListenerSpy = vi.spyOn(document, 'addEventListener');
    hook.unmount();

    await act(async () => {
      resolveClaim();
      await pendingClaim;
    });

    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(documentListenerSpy.mock.calls.some(([eventName]) => eventName === 'visibilitychange')).toBe(false);
    expect(sessionMocks.refreshEntitySession).not.toHaveBeenCalled();
    expect(listenerTracker.getActiveListenerCount()).toBe(0);
  });

  it('keeps the app locked until the previous entity session is released', async () => {
    let resolveRelease!: () => void;
    sessionMocks.releaseEntitySession.mockReturnValueOnce(new Promise<void>((resolve) => {
      resolveRelease = resolve;
    }));
    const props = createProps();
    const hook = renderHook(() => useGarageSession(props));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));

    act(() => {
      void hook.result.current.handleLogout();
    });

    await waitFor(() => expect(hook.result.current.isLoggingOut).toBe(true));
    expect(props.setView).toHaveBeenCalledWith('login');
    expect(sessionMocks.clearDeviceSession).not.toHaveBeenCalled();

    await act(async () => {
      resolveRelease();
      await Promise.resolve();
    });

    await waitFor(() => expect(hook.result.current.isLoggingOut).toBe(false));
    expect(sessionMocks.clearDeviceSession).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('keeps the device session intact after delayed release', async () => {
    let resolveRelease!: () => void;
    sessionMocks.releaseEntitySession.mockReturnValueOnce(new Promise<void>((resolve) => {
      resolveRelease = resolve;
    }));
    const hook = renderHook(() => useGarageSession(createProps()));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));

    act(() => {
      void hook.result.current.handleLogout();
    });
    await waitFor(() => expect(hook.result.current.isLoggingOut).toBe(true));

    await act(async () => {
      resolveRelease();
      await Promise.resolve();
    });

    await waitFor(() => expect(hook.result.current.isLoggingOut).toBe(false));
    expect(sessionMocks.clearDeviceSession).not.toHaveBeenCalled();
    expect(sessionMocks.deviceUser).toEqual({ uid: 'garage-owner' });
    hook.unmount();
  });

  it('sweeps stale logout attempt counters at session teardown but preserves device-scoped keys', async () => {
    // Counters from identities/sessions that never complete a successful
    // logout survive until teardown: a remote kick or abandoned modal never
    // reaches the modal's own purge, and dead identities' counters would
    // otherwise persist forever on long-lived garage devices.
    localStorage.setItem('logout_attempts:garage-1:session:old-device-uuid', '2');
    localStorage.setItem('logout_attempts:admin:session:session-lifecycle-test', '1');
    localStorage.setItem('app_garage', JSON.stringify({ id: 'garage-1' }));
    // Legacy dead keys written by very old builds — the teardown purge now
    // sweeps them (they are excluded from nothing).
    localStorage.setItem('app_admin_color', 'emerald');
    localStorage.setItem('app_theme', 'dark');
    localStorage.setItem('app_session_id', 'keep-me');
    localStorage.setItem('rq_canonical_session_id', 'session-lifecycle-test');
    localStorage.setItem(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY, 'true');

    const props = createProps();
    const hook = renderHook(() => useGarageSession(props));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));

    await act(async () => {
      await hook.result.current.handleLogout();
    });

    expect(localStorage.getItem('logout_attempts:garage-1:session:old-device-uuid')).toBeNull();
    expect(localStorage.getItem('logout_attempts:admin:session:session-lifecycle-test')).toBeNull();
    // Existing teardown contract is unchanged:
    expect(localStorage.getItem('app_garage')).toBeNull();
    // Legacy keys with no writer are swept with the rest of app_*.
    expect(localStorage.getItem('app_admin_color')).toBeNull();
    expect(localStorage.getItem('app_theme')).toBeNull();
    expect(localStorage.getItem('app_session_id')).toBe('keep-me');
    expect(localStorage.getItem('rq_canonical_session_id')).toBe('session-lifecycle-test');
    expect(localStorage.getItem(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY)).toBeNull();
    // The device session (and its canonical session id) survives logout.
    expect(sessionMocks.clearDeviceSession).not.toHaveBeenCalled();

    hook.unmount();
  });

  it('finishes in-memory logout when browser storage removal throws', async () => {
    const removeItemSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    const props = createProps();
    const hook = renderHook(() => useGarageSession(props));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));

    await act(async () => {
      await hook.result.current.handleLogout();
    });

    expect(props.setGarage).toHaveBeenCalledWith(null);
    expect(props.setDelegate).toHaveBeenCalledWith(null);
    expect(props.setView).toHaveBeenCalledWith('login');
    expect(sessionMocks.clearDeviceSession).not.toHaveBeenCalled();
    expect(hook.result.current.isLoggingOut).toBe(false);

    removeItemSpy.mockRestore();
    hook.unmount();
  });

  it('PERF: keeps the device session after logout so the next login skips the bootstrap round-trip', async () => {
    // The Worker-issued device session token is kept after
    // logout — it stays inert (worker-role gate) — so the next login's
    // runCoordinator reuses the stored credential instead of bootstrapping.
    const props = createProps();
    const hook = renderHook(() => useGarageSession(props));
    await waitFor(() => expect(hook.result.current.isSessionReady).toBe(true));
    const bootstrapsBeforeLogout = sessionMocks.ensureDeviceSession.mock.calls.length;

    await act(async () => {
      await hook.result.current.handleLogout();
    });

    // After logout: the device session store is untouched — the same uid
    // resolves and no re-bootstrap is forced by the logout path itself.
    expect(sessionMocks.clearDeviceSession).not.toHaveBeenCalled();
    expect(sessionMocks.deviceUser).toEqual({ uid: 'garage-owner' });
    expect(sessionMocks.ensureDeviceSession).toHaveBeenCalledTimes(bootstrapsBeforeLogout);

    hook.unmount();
  });
});
