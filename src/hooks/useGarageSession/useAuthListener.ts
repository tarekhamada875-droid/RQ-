/**
 * Device-session bootstrap gate — sets the session user and the auth-ready
 * gate, with a 4.5s fallback timer for boots where the bootstrap never
 * answers. Replaces the Firebase auth-state listener (Phase 1 PR 2,
 * 2026-12-06): the credential is the Worker-issued device session token.
 */
import { useEffect } from 'react';
import { ensureDeviceSession, getDeviceSessionUser, type DeviceSessionUser } from '../../services/deviceSession';
import { logDiagnostic } from '../../utils/authDiagnosticLogger';
import { debugRecorder } from '../../debug/debugRecorder';

export function useAuthListener(setUser: (u: DeviceSessionUser | null) => void, setIsAuthReady: (ready: boolean) => void) {
  useEffect(() => {
    logDiagnostic('AUTH_LISTENER_MOUNTED');
    debugRecorder.authEvent('auth_listener_mounted');
    // Timer is declared before the bootstrap so the callback can clear it when
    // the Worker actually responds — without that, the 4.5s fallback fires
    // uselessly on every boot even when the bootstrap answered in <2s (the
    // owner's debug files consistently showed auth_state_changed at boot+342ms
    // then auth_timeout_fallback at boot+4838ms doing nothing useful — wasted
    // timer slot + a confusing debug event that looks like a problem when it
    // isn't).
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    ensureDeviceSession()
      .then((user) => {
        if (cancelled) return;
        logDiagnostic('DEVICE_SESSION_READY', { uid: user?.uid || null });
        debugRecorder.authEvent('device_session_ready', { uid: user?.uid || null });
        setUser(user);
        setIsAuthReady(true);
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      })
      .catch((err) => {
        if (cancelled) return;
        logDiagnostic('DEVICE_SESSION_BOOTSTRAP_FAILED', { error: String(err?.message || err).slice(0, 200) });
        debugRecorder.authEvent('device_session_bootstrap_failed', {
          msg: String(err?.message || '').slice(0, 200),
        });
        setIsAuthReady(true);
      });
    timer = setTimeout(() => {
      logDiagnostic('AUTH_TIMEOUT_FALLBACK_TRIGGERED');
      debugRecorder.authEvent('auth_timeout_fallback', {
        hadUser: Boolean(getDeviceSessionUser()),
      });
      setIsAuthReady(true);
    }, 4500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);
}
