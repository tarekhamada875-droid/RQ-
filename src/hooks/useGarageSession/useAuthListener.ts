/**
 * Firebase auth state listener — sets the anonymous user and the auth-ready
 * gate, with a 4.5s fallback timer for boots where Firebase never answers.
 * Split from useGarageSession.ts (F1, pure move).
 */
import { useEffect } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import { auth } from '../../firebase';
import { logDiagnostic } from '../../utils/authDiagnosticLogger';
import { debugRecorder } from '../../debug/debugRecorder';

export function useAuthListener(setUser: (u: User | null) => void, setIsAuthReady: (ready: boolean) => void) {
  useEffect(() => {
    logDiagnostic('AUTH_LISTENER_MOUNTED');
    debugRecorder.authEvent('auth_listener_mounted');
    // Timer is declared before onAuthStateChanged so the listener callback
    // can clear it when Firebase actually responds — without that, the
    // 4.5s fallback fires uselessly on every boot even when Firebase
    // answered in <2s (the owner's debug files consistently showed
    // auth_state_changed at boot+342ms then auth_timeout_fallback at
    // boot+4838ms doing nothing useful — wasted timer slot + a confusing
    // debug event that looks like a problem when it isn't).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = onAuthStateChanged(auth, (u) => {
      logDiagnostic('ON_AUTH_STATE_CHANGED', {
        userPresent: Boolean(u),
        uid: u?.uid || null,
        isAnonymous: u?.isAnonymous || false,
      });
      debugRecorder.authEvent('auth_state_changed', {
        userPresent: Boolean(u),
        isAnonymous: u?.isAnonymous || false,
        uid: u?.uid || null,
      });
      setUser(u);
      setIsAuthReady(true);
      // Firebase responded — the fallback safety net isn't needed. Clear
      // the timer so auth_timeout_fallback never fires on a healthy boot.
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    });
    timer = setTimeout(() => {
      logDiagnostic('AUTH_TIMEOUT_FALLBACK_TRIGGERED');
      debugRecorder.authEvent('auth_timeout_fallback', {
        hadUser: Boolean(auth.currentUser),
      });
      setIsAuthReady(true);
    }, 4500);
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, []);
}
