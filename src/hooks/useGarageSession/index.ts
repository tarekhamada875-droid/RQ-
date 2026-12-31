/**
 * useGarageSession — coordinator. Split from the original single
 * useGarageSession.ts (F1, pure moves, zero logic edits). One module per
 * cluster:
 *   - storedEntity.ts     persisted-entity validation (module helper)
 *   - useAuthListener.ts  auth state listener + 4.5s fallback
 *   - useLogoutFlow.ts    logout cluster (confirm modal, release, purge,
 *                         api-session-expired listener)
 *   - sessionWatchdog.ts  coordinator-stuck observer
 * The session coordinator effect (claim → heartbeat → session-guard
 * snapshot) stays here — it threads through every cluster.
 */
import { useState, useEffect, useMemo, useRef } from 'react';
import { Garage, Delegate, View } from '../../types';
import { ensureDeviceSession, getDeviceSessionUser, type DeviceSessionUser } from '../../services/deviceSession';
import {
  getCanonicalSessionId,
  claimEntitySession,
  releaseEntitySession,
  refreshEntitySession,
  type EntityRole,
} from '../../services/authService';
import { debugRecorder } from '../../debug/debugRecorder';
import { APP_GARAGE_STORAGE_KEY, APP_DELEGATE_STORAGE_KEY } from '../../utils/storageKeys';

import { hasValidStoredEntity } from './storedEntity';
import { useAuthListener } from './useAuthListener';
import { useLogoutFlow } from './useLogoutFlow';
import { useSessionWatchdog } from './sessionWatchdog';

// Re-exported under a local alias so the hook body reads unambiguously next
// to the `view` value it wraps.
const isPublicSessionViewFn = isPublicSessionView;

/**
 * Views that need NO session coordinator run: the two login views. The
 * coordinator must never execute for these — its no-role branch calls
 * `setView('login')`, which would clobber them.
 */
export function isPublicSessionView(view: string): boolean {
  return view === 'login'
    || view === 'admin_login';
}

interface UseGarageSessionProps {
  view: string;
  setView: (view: View) => void;
  garage: Garage | null;
  setGarage: (g: Garage | null) => void;
  delegate: Delegate | null;
  setDelegate: (d: Delegate | null) => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export function useGarageSession({
  view,
  setView,
  garage,
  setGarage,
  delegate,
  setDelegate,
  showToast,
}: UseGarageSessionProps) {
  const [user, setUser] = useState<DeviceSessionUser | null>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [sessionId] = useState(() => getCanonicalSessionId());
  const [isSessionReady, setIsSessionReady] = useState(false);
  // Offline reopen (local-first): the claim needs the bank, but the phone's
  // notebook does not. When the claim fails while offline, the gate opens on
  // the device session and the claim is RETRIED the moment the connection
  // returns (nonce re-runs the coordinator effect).
  const [claimRetryNonce, setClaimRetryNonce] = useState(0);
  const pendingOfflineClaimRef = useRef(false);

  useAuthListener(setUser, setIsAuthReady);

  const {
    showLogoutConfirm,
    setShowLogoutConfirm,
    isLoggingOut,
    handleLogout,
    handleInitiateLogout,
    handleAccountRevoked,
    showLogoutToastOnce,
    isDeliberateLogoutRef,
  } = useLogoutFlow({
    view,
    garage,
    delegate,
    sessionId,
    setGarage,
    setDelegate,
    setView,
    showToast,
  });

  // Session scope: the role + entity the coordinator acts for. Derived from
  // the view but keyed by role/entity so navigating between admin tabs (all
  // admin_* views share role 'admin') does not restart the claim/heartbeat
  // effect — only a real role or entity change does.
  // PR O5 precedent: public views are exempt from the coordinator. The
  // invite views were removed by owner decision (2026-12-13); the predicate
  // stays so a future public view cannot re-trigger the clobber class.
  const isPublicSessionView = isPublicSessionViewFn(view);
  const scopeRole: EntityRole | null = isPublicSessionView
    ? null
    : view === 'garage'
      ? 'garage'
      : view === 'delegate_dashboard'
        ? 'delegate'
        : view.startsWith('admin_')
          ? 'admin'
          : null;
  const scopeEntityId: string | null =
    scopeRole === 'garage' ? (garage?.id ?? null)
      : scopeRole === 'delegate' ? (delegate?.id ?? null)
        : scopeRole === 'admin' ? 'auth_pin'
          : null;

  // Authoritative Session & Coordinator
  useEffect(() => {
    if (isPublicSessionView) {
      // Public views (login): no session claim, no heartbeat, and above all
      // NO setView('login') clobber from the coordinator.
      setIsSessionReady(true);
      return;
    }

    setIsSessionReady(false);

    if (!isAuthReady) {
      return;
    }

    let isMounted = true;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let visibilityHandler: (() => void) | null = null;

    const runCoordinator = async () => {
      isDeliberateLogoutRef.current = false;
      debugRecorder.sessionEvent('coordinator_start', {
        scopeRole,
        scopeEntityId,
        hasStoredGarage: hasValidStoredEntity(APP_GARAGE_STORAGE_KEY),
        hasStoredDelegate: hasValidStoredEntity(APP_DELEGATE_STORAGE_KEY),
        hasCurrentUser: Boolean(getDeviceSessionUser()),
      });
      let currentUser = getDeviceSessionUser();
      if (!currentUser) {
        debugRecorder.sessionEvent('coordinator_signin_attempt');
        try {
          currentUser = await ensureDeviceSession();
          if (!isMounted) return;
          if (isMounted) {
            setUser(currentUser);
            debugRecorder.sessionEvent('coordinator_signin_done', {
              uid: currentUser?.uid || null,
            });
          }
        } catch (authErr: unknown) {
          if (!isMounted) return;
          console.error("Device session bootstrap failed:", authErr);
          debugRecorder.sessionEvent('coordinator_signin_error', {
            code: (authErr as { code?: string } | null | undefined)?.code || null,
            msg: String((authErr as { message?: string } | null | undefined)?.message || '').slice(0, 200),
          });
          const errMsg = (authErr as { message?: string } | null | undefined)?.message || String(authErr);
          if (errMsg.includes('permission') || errMsg.includes('Permission')) {
            showLogoutToastOnce('انتهت الجلسة لعدم النشاط، يرجى تسجيل الدخول مجدداً');
            handleLogout(true);
            return;
          } else {
            showToast('تعذر تهيئة الجلسة. يرجى المحاولة مرة أخرى', 'error');
          }
          if (isMounted) setIsSessionReady(false);
          return;
        }
      } else {
        debugRecorder.sessionEvent('coordinator_signin_skipped', {
          reason: 'already_authenticated',
          uid: currentUser.uid,
        });
      }

      const activeRole = scopeRole;
      const activeEntityId = scopeEntityId;
      const docCollection = activeRole === 'garage' ? 'garages'
        : activeRole === 'delegate' ? 'delegates'
          : activeRole === 'admin' ? 'admin_settings'
            : null;

      if (!activeRole || !activeEntityId) {
        // Only wait for a stored entity when it is a valid persisted record.
        // Malformed JSON or an object without an ID must not keep protected views
        // spinning forever while the session coordinator waits for hydration.
        const hasStoredGarage = hasValidStoredEntity(APP_GARAGE_STORAGE_KEY);
        const hasStoredDelegate = hasValidStoredEntity(APP_DELEGATE_STORAGE_KEY);
        debugRecorder.sessionEvent('coordinator_no_active_role', {
          role: activeRole,
          hasStoredGarage,
          hasStoredDelegate,
        });
        if (
          (activeRole === 'garage' && hasStoredGarage) ||
          (activeRole === 'delegate' && hasStoredDelegate)
        ) {
          return;
        }

        if (isMounted) {
          setView('login');
          setIsSessionReady(true);
        }
        return;
      }

      const uid = currentUser.uid;

      debugRecorder.sessionEvent('coordinator_claim_attempt', {
        role: activeRole,
        entityId: activeEntityId,
        docCollection,
      });
      try {
        await claimEntitySession({
          role: activeRole,
          entityId: activeEntityId,
          sessionId,
          uid
        });
        if (!isMounted) return;
        if (isMounted) {
          setIsSessionReady(true);
          debugRecorder.sessionEvent('coordinator_claim_done');
        }
      } catch (err: unknown) {
        if (!isMounted) return;
        console.warn('Session claim error in coordinator:', err);
        const errMsg = (err as { message?: string } | null | undefined)?.message || String(err);
        debugRecorder.sessionEvent('coordinator_claim_error', {
          code: (err as { code?: string } | null | undefined)?.code || null,
          msg: String(errMsg).slice(0, 200),
        });
        const errorCode = (err as { code?: string } | null | undefined)?.code;
        const isGarageConnectionFailure = activeRole === 'garage'
          && (errorCode === 'NETWORK_ERROR' || errorCode === 'API_TIMEOUT');
        if (isGarageConnectionFailure || (typeof navigator !== 'undefined' && !navigator.onLine)) {
          // Offline by design: a connectivity failure is never a reason to log
          // out. Open the gate on the local session for every role and retry
          // the claim when the connection returns (online listener below).
          debugRecorder.sessionEvent('coordinator_claim_offline_deferred', {
            role: activeRole,
            entityId: activeEntityId,
          });
          pendingOfflineClaimRef.current = true;
          if (isMounted) setIsSessionReady(true);
          return;
        }
        if (errMsg.includes('permission') || errMsg.includes('Permission')) {
          showLogoutToastOnce('انتهت الجلسة لعدم النشاط، يرجى تسجيل الدخول مجدداً');
          handleLogout(true);
          return;
        }
        {
          showToast('تعذر تهيئة الجلسة. يرجى تسجيل الدخول مرة أخرى', 'error');

          // The claim may have reached the server even if its response was lost.
          // Release only this exact role/entity/session, then return to login.
          await releaseEntitySession({
            role: activeRole,
            entityId: activeEntityId,
            sessionId,
            uid,
          }).catch((releaseErr) => {
            console.warn('Failed to release uncertain session claim:', releaseErr);
          });

          if (!isMounted) return;
          handleLogout(true);
          return;
        }
      }

      let lastHeartbeatTime = Date.now();
      const sendHeartbeat = async () => {
        if (!activeRole || !activeEntityId || !getDeviceSessionUser()) return;
        // Skip heartbeat when tab is inactive/minimized to save Worker write quota
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        try {
          const refreshResult = await refreshEntitySession({
            role: activeRole,
            entityId: activeEntityId,
            sessionId,
            uid: getDeviceSessionUser()?.uid || ''
          });
          if (!isMounted) return;
          if (refreshResult === false) {
            // The server explicitly confirmed revocation. Do not leave a
            // protected screen active until a later server request fails.
            showLogoutToastOnce('تم تسجيل خروجك من جهاز آخر');
            handleLogout(true);
            return;
          }
          if (refreshResult === true) {
            lastHeartbeatTime = Date.now();
          }
        } catch (hbErr: unknown) {
          if (!isMounted) return;
          console.warn('Heartbeat refresh failed:', hbErr);
          // REMOVED (2026-11-23): the dead "هذا الحساب نشط حالياً على جهاز آخر"
          // branch. The Worker never returns SESSION_OCCUPIED /
          // DELEGATE_SESSION_OCCUPIED / ACCESS_DENIED_ACTIVE_SESSION_EXISTS
          // (multi-device login is the actual behavior — see
          // server/auth/sessionMarkers.ts). Other heartbeat errors are already
          // retried on the next interval; nothing to do here.
        }
      };

      // Admin and delegate sessions use the 24h idle window. Garage sessions
      // are exempt from inactivity expiry so long offline periods are safe.
      // Each heartbeat costs a Worker write; the existing hourly interval and
      // visibility resume check remain unchanged.
      const HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000;
      const HEARTBEAT_RESUME_GAP_MS = 30 * 60 * 1000;
      heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);

      visibilityHandler = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          if (Date.now() - lastHeartbeatTime > HEARTBEAT_RESUME_GAP_MS) {
            sendHeartbeat().catch(() => {});
          }
        }
      };

      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', visibilityHandler);
      }

      // BFF session guard (Phase 6): no direct entity listener — revoked or
      // deleted accounts are caught by server session validation instead.
      // The guard's remaining job — detecting a deleted/disabled account —
      // is fully covered server-side: validate-or-refresh-session checks
      // entity EXISTENCE and answers SESSION_REVOKED, which the hourly
      // heartbeat surfaces as refreshResult === false → force logout. On
      // delegate sessions the visible-tab dashboard poll detects the same
      // deletion even faster (GET /api/delegates/dashboard answers 404
      // DELEGATE_NOT_FOUND). Any other Worker API call answering 401 fires
      // the global api-session-expired event into the logout flow. The
      // former PR-D piggyback (caching the snapshot for the dashboard
      // poll's includeDelegate=false skip) is retired with it — the
      // dashboard poll now always carries its own delegate doc, and the
      // removed listener's reads cost more than that skip ever saved.
    };

    runCoordinator();

    return () => {
      isMounted = false;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (typeof document !== 'undefined' && visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
      }
    };
  }, [isPublicSessionView, scopeRole, scopeEntityId, isAuthReady, sessionId, claimRetryNonce]);

  // Offline-claim retry: when the connection returns, re-run the coordinator
  // so the deferred claim (and heartbeat) happen normally.
  useEffect(() => {
    const onOnline = () => {
      if (pendingOfflineClaimRef.current) {
        pendingOfflineClaimRef.current = false;
        setClaimRetryNonce((n) => n + 1);
      }
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  useSessionWatchdog(isAuthReady, isSessionReady, view);

  // Memoize the session context bucket. Without useMemo, this
  // return creates a new object on every render, causing ALL useSession()
  // consumers to re-render — even when only one value (e.g. showLogoutConfirm)
  // changed. The deps array lists every value that goes into the object.
  return useMemo(() => ({
    user,
    setUser,
    isAuthReady,
    sessionId,
    isSessionReady,
    showLogoutConfirm,
    setShowLogoutConfirm,
    isLoggingOut,
    handleLogout,
    handleInitiateLogout,
    handleAccountRevoked,
  }), [
    user,
    setUser,
    isAuthReady,
    sessionId,
    isSessionReady,
    showLogoutConfirm,
    setShowLogoutConfirm,
    isLoggingOut,
    handleLogout,
    handleInitiateLogout,
    handleAccountRevoked,
  ]);
}
