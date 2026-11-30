/**
 * Coordinator-stuck watchdog — purely observational; does NOT change app
 * behavior. After isAuthReady flips true on a protected view, if
 * isSessionReady is still false 15s later, emit a coordinator_stuck event
 * with a snapshot of why the gate might be stuck. Split from
 * useGarageSession.ts (F1, pure move).
 */
import { useEffect } from 'react';
import { auth } from '../../firebase';
import { debugRecorder } from '../../debug/debugRecorder';
import { hasValidStoredEntity } from './storedEntity';

export function useSessionWatchdog(isAuthReady: boolean, isSessionReady: boolean, view: string) {
  // AUDIT EXTENSION (2026-11-19, owner login-hang investigation):
  // The next debug file from a hung login will then show the exact moment the
  // coordinator stalled and the state at that moment — no more "0 events past
  // boot" mystery files. The 15s window is generous: normal coordinator flow
  // completes in 1-3s; anything past 15s is a real hang worth flagging.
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
        hasStoredGarage: hasValidStoredEntity('app_garage'),
        hasStoredDelegate: hasValidStoredEntity('app_delegate'),
        hasCurrentUser: Boolean(auth.currentUser),
        uid: auth.currentUser?.uid || null,
        isAnonymous: auth.currentUser?.isAnonymous ?? null,
      });
    }, 15_000);

    return () => clearTimeout(stuckTimer);
  }, [isAuthReady, isSessionReady, view]);
}
