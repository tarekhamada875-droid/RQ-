/**
 * useGarageSession — coordinator. Split from the original single
 * useGarageSession.ts (F1, pure moves, zero logic edits). One module per
 * cluster:
 *   - storedEntity.ts     persisted-entity validation (module helper)
 *   - useAuthListener.ts  Firebase auth state listener + 4.5s fallback
 *   - useLogoutFlow.ts    logout cluster (confirm modal, release, purge,
 *                         api-session-expired listener)
 *   - sessionWatchdog.ts  coordinator-stuck observer
 * The session coordinator effect (claim → heartbeat → session-guard
 * snapshot) stays here — it threads through every cluster.
 */
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { User } from 'firebase/auth';
import { auth, db } from '../../firebase';
import { doc, onSnapshot } from 'firebase/firestore';
import { Garage } from '../../types';
import {
  getCanonicalSessionId,
  claimEntitySession,
  releaseEntitySession,
  refreshEntitySession,
} from '../../services/authSessionService';
import { signInAnonymouslyOnce } from '../../services/anonymousAuth';
import { listenerTracker } from '../../utils/listenerTracker';
import { debugRecorder } from '../../debug/debugRecorder';

import { hasValidStoredEntity } from './storedEntity';
import { useAuthListener } from './useAuthListener';
import { useLogoutFlow } from './useLogoutFlow';
import { useSessionWatchdog } from './sessionWatchdog';

interface UseGarageSessionProps {
  view: string;
  setView: (view: any) => void;
  garage: Garage | null;
  setGarage: (g: Garage | null) => void;
  delegate: any | null;
  setDelegate: (d: any | null) => void;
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
  const [user, setUser] = useState<User | null>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [sessionId] = useState(() => getCanonicalSessionId());
  const [isSessionReady, setIsSessionReady] = useState(false);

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

  // PR-D piggyback: latest entity-doc snapshot captured by the session-guard
  // onSnapshot below. Exposed via getLatestEntitySnapshot() so useGarageSync's
  // delegate dashboard poll can pass includeDelegate=false to the Worker and
  // skip the duplicate delegate doc read. NO new listener is created — this
  // ref is fed by the existing session-guard onSnapshot.
  const latestEntitySnapshotRef = useRef<{ data: Record<string, unknown> | null; receivedAt: number } | null>(null);
  const getLatestEntitySnapshot = useCallback(() => latestEntitySnapshotRef.current, []);

  // Authoritative Session & Coordinator
  useEffect(() => {
    if (view === 'login' || view === 'admin_login') {
      setIsSessionReady(true);
      return;
    }

    setIsSessionReady(false);

    if (!isAuthReady) {
      return;
    }

    let isMounted = true;
    let unsubSnapshot: (() => void) | null = null;
    let heartbeatTimer: any = null;
    let visibilityHandler: (() => void) | null = null;

    const runCoordinator = async () => {
      isDeliberateLogoutRef.current = false;
      debugRecorder.sessionEvent('coordinator_start', {
        view,
        hasStoredGarage: hasValidStoredEntity('app_garage'),
        hasStoredDelegate: hasValidStoredEntity('app_delegate'),
        hasCurrentUser: Boolean(auth.currentUser),
      });
      let currentUser = auth.currentUser;
      if (!currentUser) {
        debugRecorder.sessionEvent('coordinator_signin_attempt');
        try {
          currentUser = await signInAnonymouslyOnce();
          if (!isMounted) return;
          if (isMounted) {
            setUser(currentUser);
            debugRecorder.sessionEvent('coordinator_signin_done', {
              uid: currentUser?.uid || null,
              isAnonymous: currentUser?.isAnonymous ?? null,
            });
          }
        } catch (authErr: any) {
          if (!isMounted) return;
          console.error("Anonymous authentication failed:", authErr);
          debugRecorder.sessionEvent('coordinator_signin_error', {
            code: authErr?.code || null,
            msg: String(authErr?.message || '').slice(0, 200),
          });
          const errMsg = authErr?.message || String(authErr);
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

      let activeRole: 'garage' | 'delegate' | 'admin' | null = null;
      let activeEntityId: string | null = null;
      let docCollection: 'garages' | 'delegates' | 'admin_settings' | null = null;

      if (view === 'garage') {
        if (garage) {
          activeRole = 'garage';
          activeEntityId = garage.id;
          docCollection = 'garages';
        }
      } else if (view === 'delegate_dashboard' && delegate) {
        activeRole = 'delegate';
        activeEntityId = delegate.id;
        docCollection = 'delegates';
      } else if (view === 'admin_dashboard' || view.startsWith('admin_')) {
        activeRole = 'admin';
        activeEntityId = 'auth_pin';
        docCollection = 'admin_settings';
      }

      if (!activeRole || !activeEntityId) {
        // Only wait for a stored entity when it is a valid persisted record.
        // Malformed JSON or an object without an ID must not keep protected views
        // spinning forever while the session coordinator waits for hydration.
        const hasStoredGarage = hasValidStoredEntity('app_garage');
        const hasStoredDelegate = hasValidStoredEntity('app_delegate');
        debugRecorder.sessionEvent('coordinator_no_active_role', {
          view,
          hasStoredGarage,
          hasStoredDelegate,
        });
        if (
          (view === 'garage' && hasStoredGarage) ||
          (view === 'delegate_dashboard' && hasStoredDelegate)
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
      } catch (err: any) {
        if (!isMounted) return;
        console.warn('Session claim error in coordinator:', err);
        const errMsg = err?.message || String(err);
        debugRecorder.sessionEvent('coordinator_claim_error', {
          code: err?.code || null,
          msg: String(errMsg).slice(0, 200),
        });
        if (errMsg.includes('permission') || errMsg.includes('Permission')) {
          showLogoutToastOnce('انتهت الجلسة لعدم النشاط، يرجى تسجيل الدخول مجدداً');
          handleLogout(true);
          return;
        } else {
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
        if (!activeRole || !activeEntityId || !auth.currentUser) return;
        // Skip heartbeat when tab is inactive/minimized to save Firebase Spark write quota
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        try {
          const refreshResult = await refreshEntitySession({
            role: activeRole,
            entityId: activeEntityId,
            sessionId,
            uid: auth.currentUser.uid
          });
          if (!isMounted) return;
          if (refreshResult === false) {
            // The server explicitly confirmed revocation. Do not leave a
            // protected screen active until a later Firestore request fails.
            showLogoutToastOnce('تم تسجيل خروجك من جهاز آخر');
            handleLogout(true);
            return;
          }
          if (refreshResult === true) {
            lastHeartbeatTime = Date.now();
          }
        } catch (hbErr: any) {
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

      // Each heartbeat costs Firestore writes on the Worker. The session timeout is
      // 24h, so a 60-minute interval (24 heartbeats/session) is more than enough to
      // keep it fresh. The Worker now only writes the session_index doc on heartbeat
      // (not the entity/root docs), so each heartbeat is 1 write instead of 3.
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

      if (docCollection && activeEntityId && docCollection !== 'garages') {
        // Audit F-4 (Phase 3b, 2026-11-26): the session guard no longer
        // attaches an onSnapshot to garages/{id} for garage-owner sessions.
        // The data-feed listener in useGarageSync (subscribeToGarage) is the
        // single Firestore listener for that doc and also handles account-
        // deletion detection via the onAccountRevoked callback. The guard
        // still attaches for delegate (delegates/{id}) and admin
        // (admin_settings/auth_pin) sessions —
        // those watch different docs with no feed overlap.
        //
        // The piggyback ref (latestEntitySnapshotRef) is still captured
        // here for delegate sessions — that's the only session type where
        // getLatestEntitySnapshot is actually read (by the delegate dashboard
        // poll in useGarageSync). For admin sessions the ref is captured
        // but never read, same as before.
        const entityDocRef = doc(db, docCollection, activeEntityId);
        let isEvicting = false;

        const unsubscribeEntitySnapshot = onSnapshot(entityDocRef, async (snapshot) => {
          if (!isMounted || isDeliberateLogoutRef.current || isEvicting) return;
          // Ignore offline cached snapshots - they can be stale and cause false evictions
          if (snapshot.metadata.fromCache) return;

          if (!snapshot.exists()) {
            isEvicting = true;
            showToast('عذراً، تم حذف أو تعطيل هذا الحساب من قبل مدير النظام.', 'error');
            handleLogout(true);
            return;
          }
          const data = snapshot.data();
          // Piggyback: cache the fresh server snapshot so useGarageSync's
          // delegate dashboard poll can pass includeDelegate=false and skip the
          // duplicate delegate doc read on the Worker. Stored in a ref (not state)
          // to avoid extra re-renders — the dashboard poll reads it synchronously.
          latestEntitySnapshotRef.current = { data: data || null, receivedAt: Date.now() };
          // Session revocation is deliberately NOT detected here. The entity
          // doc's activeSessionIds array is advisory bookkeeping with several
          // non-transactional writers on the Worker; treating a missing marker
          // as eviction force-logged-out live devices whose session doc was
          // still active (the 2026-11-13 "logged out from another device"
          // incident). The authoritative revocation record is the device
          // session doc, which the browser cannot read directly; it reaches
          // this client through (a) any Worker API call answering 401 (the
          // global api-session-expired event), and (b) the hourly
          // validate-or-refresh heartbeat. Both paths already force logout.
        }, (err) => {
          console.warn('Entity lock snapshot warning:', err);
        });
        const unregisterSessionSnapshot = listenerTracker.register(`session_guard/${docCollection}/${activeEntityId}`);
        unsubSnapshot = () => {
          try {
            unsubscribeEntitySnapshot();
          } finally {
            unregisterSessionSnapshot();
          }
        };
      }
    };

    runCoordinator();

    return () => {
      isMounted = false;
      if (unsubSnapshot) unsubSnapshot();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (typeof document !== 'undefined' && visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
      }
    };
  }, [view, isAuthReady, sessionId, garage?.id, delegate?.id]);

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
    getLatestEntitySnapshot,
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
    getLatestEntitySnapshot,
  ]);
}
