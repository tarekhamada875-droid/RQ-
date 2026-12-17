/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useTransactionLock } from './useTransactionLock';

// Owner decision 2026-12-17: the online-era 3-second minimum floor is gone.
// The lock guards exactly the in-flight window — the UI unlocks the instant
// the write confirms, and a tap landing mid-write still gets the guard.
describe('useTransactionLock (no minimum floor)', () => {
  it('locks only while in flight — release clears it immediately, no 3s floor', async () => {
    const { result } = renderHook(() => useTransactionLock(false));

    const { isTransactionLocked, acquireTransactionLock, releaseTransactionLock } = result.current;

    expect(isTransactionLocked()).toBe(false);

    act(() => {
      acquireTransactionLock();
    });
    expect(isTransactionLocked()).toBe(true);

    // The release resolves instantly — no waiting out a minimum window.
    const start = Date.now();
    await act(async () => {
      await releaseTransactionLock();
    });
    expect(Date.now() - start).toBeLessThan(100);
    expect(isTransactionLocked()).toBe(false);
  });

  it('still guards the write itself: locked while isLoading is true', () => {
    const { result } = renderHook(() => useTransactionLock(true));
    expect(result.current.isTransactionLocked()).toBe(true);
  });

  it('a real 3s wait never happens: the release promise settles long before a floor would end', async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useTransactionLock(false));
      act(() => {
        result.current.acquireTransactionLock();
      });
      let released = false;
      const releasePromise = result.current.releaseTransactionLock().then(() => {
        released = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(released).toBe(true);
      await releasePromise;
    } finally {
      vi.useRealTimers();
    }
  });
});
