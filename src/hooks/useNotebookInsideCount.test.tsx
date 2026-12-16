/**
 * useNotebookInsideCount tests — pins the owner bug report 2026-12-16:
 * after a reload the "السيارات بالداخل" card showed the server's frozen
 * `carsInside` (9) instead of the notebook's truth (21). The hook must read
 * the notebook's inside list, refresh on the notebook change signal, and
 * return null when the notebook is not running (legacy flag-off escape).
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNotebookStorage } from '../offline/memoryStorage';
import { setNotebookForTests } from '../offline/notebookInstance';
import { notifyNotebookChanged } from '../offline/notebookEvents';
import { setLocalFirstEnabled } from '../offline/flag';
import type { NotebookGarageProfile, NotebookStorage } from '../offline/types';
import { useNotebookInsideCount } from './useNotebookInsideCount';
import { notebookCheckIn, notebookCheckOut } from '../offline/engine';
import { getCairoDateKey } from '../../server/projections';

vi.mock('../services/deviceSession', () => ({
  getDeviceSessionUser: () => ({ uid: 'garage-uid-1' })
}));

async function seedProfile(storage: NotebookStorage): Promise<void> {
  const profile: NotebookGarageProfile = {
    exists: true,
    isDeleting: false,
    isLocked: false,
    isSuspended: false,
    hourlyRate: 20,
    overnightRate: 100,
    todayCount: 0,
    lastTransactionDate: null,
    todayRevenue: 0,
    totalRevenue: 0,
    totalVehiclesOut: 0,
    packageEndsAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    subscribersSyncedAt: null
  };
  await storage.putGarageProfile(profile);
}

describe('useNotebookInsideCount', () => {
  let storage: NotebookStorage;

  beforeEach(() => {
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
    setLocalFirstEnabled(true);
  });

  it('returns the notebook inside count after a reload — not the stale server field', async () => {
    await seedProfile(storage);
    for (let i = 1; i <= 21; i += 1) {
      await notebookCheckIn(storage, {
        plateRaw: `ABC${i}123${i}`,
        plateNumber: `123${i}`,
        type: 'hourly',
        today: getCairoDateKey(new Date()),
        actor: { uid: 'garage-uid-1', role: 'garage', entityId: 'g1', staffName: 'مدير الجراج' },
        now: Date.now()
      });
    }

    const { result } = renderHook(() => useNotebookInsideCount('g1'));
    await waitFor(() => expect(result.current).toBe(21));
  });

  it('refreshes when the notebook change signal fires (check-out drops the count)', async () => {
    await seedProfile(storage);
    await notebookCheckIn(storage, {
      plateRaw: 'ABC1234',
      plateNumber: '1234',
      type: 'hourly',
      today: getCairoDateKey(new Date()),
      actor: { uid: 'garage-uid-1', role: 'garage', entityId: 'g1', staffName: 'مدير الجراج' },
      now: Date.now()
    });

    const { result } = renderHook(() => useNotebookInsideCount('g1'));
    await waitFor(() => expect(result.current).toBe(1));

    await act(async () => {
      await notebookCheckOut(storage, {
        plateRaw: 'ABC1234',
        actor: { uid: 'garage-uid-1', role: 'garage', entityId: 'g1', staffName: 'مدير الجراج' },
        today: getCairoDateKey(new Date()),
        now: Date.now()
      });
      notifyNotebookChanged();
    });
    await waitFor(() => expect(result.current).toBe(0));
  });

  it('returns null when the notebook engine is off (legacy flag-off escape)', async () => {
    setLocalFirstEnabled(false);
    const { result } = renderHook(() => useNotebookInsideCount('g1'));
    expect(result.current).toBeNull();
  });
});
