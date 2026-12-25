/**
 * Coordinator-stuck watchdog — purely observational; does NOT change app
 * behavior. After isAuthReady flips true on a protected view, if
 * isSessionReady is still false 15s later, emit a coordinator_stuck event
 * with a snapshot of why the gate might be stuck. Split from
 * useGarageSession.ts (F1, pure move).
 */
import { useEffect } from 'react';
import { getDeviceSessionUser } from '../../services/deviceSession';
import { debugRecorder } from '../../debug/debugRecorder';
import { APP_GARAGE_STORAGE_KEY, APP_DELEGATE_STORAGE_KEY } from '../../utils/storageKeys';
import { hasValidStoredEntity } from './storedEntity';

export function useSessionWatchdog(isAuthReady: boolean, isSessionReady: boolean, view: string) {
  useEffect(() => {
    if (!isAuthReady) return;
    if (isSessionReady) return;
    // Public views set isSessionReady=true immediately (see coordinator effect
    // above); the watchdog would never fire on them. Skip to avoid spurious
    // timers in the deps array.
    if (view === 'login' || view === 'admin_login') return;

    const stuckTimer = setTimeout(() => {
      debugRecorder.sessionEvent('coordinator_stuck', {
        view,
        msSinceAuthReady: 15_000,
        hasStoredGarage: hasValidStoredEntity(APP_GARAGE_STORAGE_KEY),
        hasStoredDelegate: hasValidStoredEntity(APP_DELEGATE_STORAGE_KEY),
        hasCurrentUser: Boolean(getDeviceSessionUser()),
        uid: getDeviceSessionUser()?.uid || null,
      });
    }, 15_000);

    return () => clearTimeout(stuckTimer);
  }, [isAuthReady, isSessionReady, view]);
}
