/**
 * Box-balance bridge tests — the hook must mirror the notebook's chip-box:
 * remaining chips while a box is active (server wallet is 0 by design),
 * null when no box exists, and an instant refresh when a chip burns or the
 * box is cut/settled (the notebook change signal).
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useBoxBalance } from './useBoxBalance';
import { createMemoryNotebookStorage } from '../offline/memoryStorage';
import { setNotebookForTests } from '../offline/notebookInstance';
import { setLocalFirstEnabled } from '../offline/flag';
import { notifyNotebookChanged } from '../offline/notebookEvents';
import type { ChipBoxState } from '../offline/types';

const storage = createMemoryNotebookStorage();

function boxOf(chips: number, burnedSeqs: number[]): ChipBoxState {
  const burnedPlates: Record<number, string> = {};
  for (const seq of burnedSeqs) burnedPlates[seq] = `plate-${seq}`;
  return {
    boxId: 'box-1',
    token: 'token-1',
    chips,
    deviceId: 'device-1',
    issuedAt: 1000,
    burnedSeqs,
    burnedPlates
  };
}

describe('useBoxBalance', () => {
  beforeEach(() => {
    setLocalFirstEnabled(true);
    setNotebookForTests(storage);
  });

  it('returns null when no box exists (wallet is the balance)', async () => {
    await act(async () => {
      await storage.clearBox();
    });
    const { result } = renderHook(() => useBoxBalance('garage-1', true));
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('returns remaining chips while a box is active', async () => {
    await act(async () => {
      await storage.putBox(boxOf(50, [1, 2, 3]));
    });
    const { result } = renderHook(() => useBoxBalance('garage-1', true));
    await waitFor(() => expect(result.current).toBe(47));
  });

  it('refreshes instantly when the notebook signals a change', async () => {
    await act(async () => {
      await storage.putBox(boxOf(10, []));
    });
    const { result } = renderHook(() => useBoxBalance('garage-1', true));
    await waitFor(() => expect(result.current).toBe(10));

    await act(async () => {
      await storage.putBox(boxOf(10, [1]));
      notifyNotebookChanged();
    });
    await waitFor(() => expect(result.current).toBe(9));

    await act(async () => {
      await storage.clearBox();
      notifyNotebookChanged();
    });
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('stays null when disabled or the flag is off', async () => {
    await act(async () => {
      await storage.putBox(boxOf(10, []));
    });
    const disabled = renderHook(() => useBoxBalance('garage-1', false));
    await waitFor(() => expect(disabled.result.current).toBeNull());

    setLocalFirstEnabled(false);
    const flagged = renderHook(() => useBoxBalance('garage-1', true));
    await waitFor(() => expect(flagged.result.current).toBeNull());
  });
});
