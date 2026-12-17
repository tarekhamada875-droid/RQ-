/**
 * Transaction lock — a shared, per-garage in-flight guard that prevents
 * overlapping check-in, check-out, and delete. Split from
 * useVehicleOperations.ts (F1, pure move).
 *
 * Owner decision 2026-12-17: the online-era 3-second minimum floor is
 * deleted as if it never existed. In the local-first model the notebook
 * write confirms in milliseconds, so the floor protected nothing — it only
 * taxed every car. The lock now guards exactly the in-flight window: a tap
 * that lands while a write is genuinely running gets the "اضغط تاني"
 * toast, and the UI unlocks the instant the write confirms.
 *
 * isLoading is still part of the guard so a write that spans renders is
 * never missed.
 */
import { useRef, useCallback } from 'react';

export function useTransactionLock(isLoading: boolean) {
  const inFlightRef = useRef(false);

  /** Returns true while a transaction is genuinely in flight. Checked
   *  synchronously by both check-in and check-out guards. */
  const isTransactionLocked = useCallback(() => {
    return inFlightRef.current || isLoading;
  }, [isLoading]);

  /** Acquires the lock. Called at the start of check-in / check-out / delete. */
  const acquireTransactionLock = useCallback(() => {
    inFlightRef.current = true;
  }, []);

  /** Releases the lock. Kept async — every caller awaits it before clearing
   *  isLoading, so the in-flight flag can never outlive the write. */
  const releaseTransactionLock = useCallback(async () => {
    inFlightRef.current = false;
  }, []);

  return { isTransactionLocked, acquireTransactionLock, releaseTransactionLock };
}
