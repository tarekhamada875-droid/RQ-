/**
 * Logout flow — the deliberate-vs-remote-kick tracking, local owner-state
 * purge, session release with timeout, the confirm-modal state, the
 * toast-once throttle, and the global api-session-expired listener.
 * Split from useGarageSession.ts (F1, pure move).
 */
import { useState, useRef, useCallback, useEffect } from 'react';
import { auth } from '../../firebase';
import { releaseEntitySession, type EntityRole } from '../../services/authSessionService';

interface UseLogoutFlowProps {
  view: string;
  garage: any | null;
  delegate: any | null;
  sessionId: string;
  setGarage: (g: any | null) => void;
  setDelegate: (d: any | null) => void;
  setView: (view: any) => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export function useLogoutFlow({
  view,
  garage,
  delegate,
  sessionId,
  setGarage,
  setDelegate,
  setView,
  showToast,
}: UseLogoutFlowProps) {
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const logoutInProgressRef = useRef(false);
  // Track intentional manual logout vs remote kick
  const isDeliberateLogoutRef = useRef<boolean>(false);

  // Logout handler
  const handleLogout = useCallback(async (isRemoteKicked: boolean = false) => {
    if (logoutInProgressRef.current) return;
    logoutInProgressRef.current = true;
    setIsLoggingOut(true);
    if (!isRemoteKicked) {
      isDeliberateLogoutRef.current = true;
    }

    // Capture active role & entity info before clearing local state
    let activeRole: EntityRole | null = null;
    let activeEntityId: string | null = null;
    const currentUser = auth.currentUser;

    if (view === 'garage') {
      if (garage) {
        activeRole = 'garage';
        activeEntityId = garage.id;
      }
    } else if (view === 'delegate_dashboard' && delegate) {
      activeRole = 'delegate';
      activeEntityId = delegate.id;
    } else if (view === 'admin_dashboard' || view.startsWith('admin_')) {
      activeRole = 'admin';
      activeEntityId = 'auth_pin';
    }

    // Storage may be disabled or quota/security-restricted. Never let it interrupt
    // clearing in-memory owner state or the authoritative session cleanup.
    try {
      Object.keys(localStorage).forEach(key => {
        const isAppKey = key.startsWith('app_') && key !== 'app_session_id';
        // STORAGE (DevTools runtime audit 2026-11-11, follow-up to the
        // successful-logout purge): attempt counters are scoped per
        // (identity, device session) as `logout_attempts:<identity>:session:<id>`.
        // A session that ends without the modal's success path — remote kick,
        // forced expiry, abandoned modal — leaves its counter behind, and
        // counters of identities that never log in again stay forever. A new
        // login starts a fresh attempt budget, so at session teardown every
        // logout_attempts:* key on this device is dead weight.
        const isLogoutAttemptKey = key.startsWith('logout_attempts:');
        // Audit fix (2026-11-21): subscriber drafts (plate / owner name /
        // phone) are customer PII written by the subscriber form. They were
        // NOT covered by the app_* purge, so after logout the next garage
        // logging into this device saw the PREVIOUS garage's customers
        // pre-filled in the subscriber form.
        const isSubscriberDraftKey = key === 'sub_plate' || key === 'sub_name' || key === 'sub_phone';
        if (isAppKey || isLogoutAttemptKey || isSubscriberDraftKey) {
          try { localStorage.removeItem(key); } catch { /* Continue clearing other keys. */ }
        }
      });
    } catch (storageError) {
      console.warn('تعذر مسح بعض بيانات الجلسة المحفوظة.', storageError);
    }

    setGarage(null);
    setDelegate(null);
    setView('login');
    setShowLogoutConfirm(false);

    // Keep login UI blocked until release/sign-out finishes. Otherwise a fast
    // re-login can race the previous session's asynchronous cleanup.
    let releaseTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!isRemoteKicked && currentUser && activeRole && activeEntityId) {
        const release = releaseEntitySession({
          role: activeRole,
          entityId: activeEntityId,
          sessionId,
          uid: currentUser.uid
        });
        await Promise.race([
          release,
          new Promise<void>((_, reject) => {
            releaseTimeout = setTimeout(() => reject(new Error('SESSION_RELEASE_TIMEOUT')), 8000);
          })
        ]);
      }
    } catch (error) {
      console.warn('تعذر إكمال تحرير الجلسة قبل انتهاء المهلة.', error);
    } finally {
      if (releaseTimeout) clearTimeout(releaseTimeout);
      // PERF (2026-11-20, owner login-latency investigation): we no longer
      // call signOut(auth) on logout. The Firebase anonymous account is
      // REUSED on next login — signInAnonymouslyOnce() short-circuits when
      // auth.currentUser already exists (see anonymousAuth.ts:31), so the
      // 2-second Firebase round-trip to create a new anonymous account is
      // skipped entirely. This cuts login time roughly in half on slow
      // networks (4.5s -> 2.5s on 1.9 Mbps, 8-10s -> 4-5s on bad days).
      //
      // SECURITY: this does not weaken security. The Firebase anonymous
      // account has no permissions — it's just an identity token used as
      // the uid in Worker API calls. The Worker's PIN verification and
      // session claim still gate access to actual data. The previous
      // signOut was purely cosmetic: it destroyed the account but the
      // PIN check was already the security gate.
      //
      // SIDE EFFECT: stopped accumulating orphaned anonymous accounts in
      // the Firebase Auth database. The owner's debug files showed 9
      // different uids created over 2 days of normal use — each one
      // cost a 2-second Firebase round-trip AND is now garbage in the
      // Firebase Auth user table that has to be cleaned up separately.
      // Keeping the account alive eliminates both costs.
      logoutInProgressRef.current = false;
      setIsLoggingOut(false);
    }
  }, [view, garage, delegate, sessionId, setGarage, setDelegate, setView]);

  const handleInitiateLogout = () => {
    setShowLogoutConfirm(true);
  };

  // Track last logout toast time to prevent multiple stacked toasts when session expires
  const lastLogoutToastRef = useRef<number>(0);

  const showLogoutToastOnce = useCallback((msg: string) => {
    if (isDeliberateLogoutRef.current) return;
    const now = Date.now();
    if (now - lastLogoutToastRef.current > 3000) {
      lastLogoutToastRef.current = now;
      showToast(msg, 'error');
    }
  }, [showToast]);

  // Audit F-4 (Phase 3b, 2026-11-26): for garage-owner sessions, the session
  // guard no longer attaches its own onSnapshot to garages/{id} — the data-feed
  // listener in useGarageSync is the single listener and also handles account
  // deletion/disabling detection. This callback is invoked by the feed when it
  // receives a fresh (non-cached) snapshot where the garage doc no longer
  // exists. It performs the exact same toast + force-logout the guard used to
  // do, just routed through the feed's single onSnapshot instead of a
  // redundant second one.
  const handleAccountRevoked = useCallback(() => {
    showToast('عذراً، تم حذف أو تعطيل هذا الحساب من قبل مدير النظام.', 'error');
    void handleLogout(true);
  }, [showToast, handleLogout]);

  // API Session Expiration Listener
  useEffect(() => {
    const handleApiSessionExpired = (e: any) => {
      if (isDeliberateLogoutRef.current) return;
      console.warn('[Session] Global api-session-expired event detected. Triggering forced logout:', e.detail);
      const detail = e.detail || {};
      const msg = detail.error || 'انتهت الجلسة لعدم النشاط، يرجى تسجيل الدخول مجدداً';
      showLogoutToastOnce(msg);
      handleLogout(true);
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('api-session-expired', handleApiSessionExpired);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('api-session-expired', handleApiSessionExpired);
      }
    };
  }, [handleLogout, showLogoutToastOnce]);

  return {
    showLogoutConfirm,
    setShowLogoutConfirm,
    isLoggingOut,
    handleLogout,
    handleInitiateLogout,
    handleAccountRevoked,
    showLogoutToastOnce,
    isDeliberateLogoutRef,
  };
}
