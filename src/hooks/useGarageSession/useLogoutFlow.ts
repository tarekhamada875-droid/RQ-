/**
 * Logout flow — the deliberate-vs-remote-kick tracking, local owner-state
 * purge, session release with timeout, the confirm-modal state, the
 * toast-once throttle, and the global api-session-expired listener.
 * Split from useGarageSession.ts (F1, pure move).
 */
import { useState, useRef, useCallback, useEffect } from 'react';
import { getDeviceSessionUser } from '../../services/deviceSession';
import type { Delegate, Garage, View } from '../../types';
import { releaseEntitySession, type EntityRole } from '../../services/authService';
import {
  LEGACY_APP_SESSION_ID_STORAGE_KEY,
  SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY,
} from '../../utils/storageKeys';

interface UseLogoutFlowProps {
  view: string;
  garage: Garage | null;
  delegate: Delegate | null;
  sessionId: string;
  setGarage: (g: Garage | null) => void;
  setDelegate: (d: Delegate | null) => void;
  setView: (view: View) => void;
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
    if (!isRemoteKicked && view === 'garage' && typeof navigator !== 'undefined' && !navigator.onLine) return;
    logoutInProgressRef.current = true;
    setIsLoggingOut(true);
    if (!isRemoteKicked) {
      isDeliberateLogoutRef.current = true;
    }

    // Capture active role & entity info before clearing local state
    let activeRole: EntityRole | null = null;
    let activeEntityId: string | null = null;
    const currentUser = getDeviceSessionUser();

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
        const isAppKey = key.startsWith('app_') && key !== LEGACY_APP_SESSION_ID_STORAGE_KEY;
        // STORAGE (DevTools runtime audit 2026-11-11, follow-up to the
        // successful-logout purge): attempt counters are scoped per
        // (identity, device session) as `logout_attempts:<identity>:session:<id>`.
        // A session that ends without the modal's success path — remote kick,
        // forced expiry, abandoned modal — leaves its counter behind, and
        // counters of identities that never log in again stay forever. A new
        // login starts a fresh attempt budget, so at session teardown every
        // logout_attempts:* key on this device is dead weight.
        const isLogoutAttemptKey = key.startsWith('logout_attempts:');
        const isSubscriberDraftKey = key === 'sub_plate'
          || key === 'sub_name'
          || key === 'sub_phone'
          || key === SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY;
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
      logoutInProgressRef.current = false;
      setIsLoggingOut(false);
    }
  }, [view, garage, delegate, sessionId, setGarage, setDelegate, setView]);

  const handleInitiateLogout = () => {
    if (view === 'garage' && typeof navigator !== 'undefined' && !navigator.onLine) return;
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

  const handleAccountRevoked = useCallback(() => {
    showToast('عذراً، تم حذف أو تعطيل هذا الحساب من قبل مدير النظام.', 'error');
    void handleLogout(true);
  }, [showToast, handleLogout]);

  // API Session Expiration Listener
  useEffect(() => {
    const handleApiSessionExpired = (e: Event) => {
      if (isDeliberateLogoutRef.current) return;
      const detail = (e as CustomEvent<{ error?: string }>).detail || {};
      console.warn('[Session] Global api-session-expired event detected. Triggering forced logout:', detail);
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
