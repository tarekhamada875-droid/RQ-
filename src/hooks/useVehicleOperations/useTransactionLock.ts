/**
 * Transaction lock — a shared, per-garage transaction lock that prevents
 * overlapping check-in, check-out, and delete. Split from
 * useVehicleOperations.ts (F1, pure move).
 *
 * The lock has a 3-second minimum floor from submission — even if the Worker
 * responds instantly, controls stay disabled (isLoading stays true) until the
 * feedback animation has had time to complete. A slow request extends the
 * lock; the timer does NOT cancel or expire the request.
 *
 * IMPORTANT: isLoading must stay true for the ENTIRE lock window, not just
 * the request. The finally block must release the lock BEFORE setting
 * isLoading false, so the UI stays visibly disabled until the 3s floor ends.
 */
import { useRef, useCallback } from 'react';

export function useTransactionLock(isLoading: boolean) {
  const MIN_LOCK_MS = 3000;
  const transactionLockUntilRef = useRef<number>(0);

  /** Returns true if a transaction is currently locked (in-flight or within
   *  the minimum feedback window). Checked synchronously by both check-in
   *  and check-out guards. */
  const isTransactionLocked = useCallback(() => {
    return Date.now() < transactionLockUntilRef.current || isLoading;
  }, [isLoading]);

  /** Acquires the lock. Called at the start of check-in / check-out / delete.
   *  Sets the minimum floor; the request itself may extend it. */
  const acquireTransactionLock = useCallback(() => {
    transactionLockUntilRef.current = Date.now() + MIN_LOCK_MS;
  }, []);

  /** Releases the lock, but not before the minimum floor has elapsed. Resolves
   *  immediately if the floor has passed, otherwise waits the remainder.
   *  MUST be awaited BEFORE setting isLoading false, so the UI stays visibly
   *  disabled for the entire 3s window. */
  const releaseTransactionLock = useCallback(async () => {
    const remaining = transactionLockUntilRef.current - Date.now();
    if (remaining > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, remaining));
    }
    transactionLockUntilRef.current = 0;
  }, []);

  return { isTransactionLocked, acquireTransactionLock, releaseTransactionLock };
}
