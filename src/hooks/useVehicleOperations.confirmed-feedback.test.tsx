import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { Garage, Vehicle } from '../types';
import { vehicleService } from '../services';
import { soundManager } from '../utils/sounds';
import { formatPlateNumber } from '../utils/plates';
import { useVehicleOperations } from './useVehicleOperations';
import { setLocalFirstEnabled } from '../offline/flag';
import { ServerTimeProvider } from './serverTimeContext';

vi.mock('../services', () => { const _svc = {
    checkInVehicle: vi.fn(),
    checkOutVehicle: vi.fn(),
    deleteVehicle: vi.fn(),
    getSubscriberByPlateOnce: vi.fn(),
  }; return { garageService: _svc, garageDeletionService: _svc, vehicleService: _svc, delegateService: _svc, adminService: _svc, authService: _svc }; });

vi.mock('../utils/sounds', () => ({
  soundManager: { play: vi.fn() },
}));

// These tests pin the SERVER-path feedback contract. The local-first flip
// (Phase 4b) routes credit garages to the notebook by default, so they run
// with the kill switch on — the notebook path is covered in src/offline.
beforeEach(() => {
  setLocalFirstEnabled(false);
});

afterEach(() => {
  setLocalFirstEnabled(true);
  cleanup();
  vi.clearAllMocks();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createGarage(overrides: Partial<Garage> = {}): Garage {
  return {
    id: 'garage_confirmed_feedback',
    name: 'جراج الاختبار',
    credits: 5,
    carsInside: 0,
    todayCount: 0,
    todayRevenue: 0,
    totalVehiclesOut: 0,
    totalRevenue: 0,
    hasMonthlySubscribers: false,
    billingModel: 'prepaid_credits',
    ...overrides,
  } as Garage;
}

function renderOperations(initialGarage: Garage) {
  const showToast = vi.fn();
  const closeKeyboard = vi.fn();

  const hook = renderHook(() => {
    const [garage, setGarage] = useState<Garage | null>(initialGarage);
    const operations = useVehicleOperations({
      garage,
      setGarage,
      isOnline: true,
      showToast,
      closeKeyboard,
    });
    return { garage, ...operations };
  }, { wrapper: ({ children }) => <ServerTimeProvider>{children}</ServerTimeProvider> });

  return { ...hook, showToast };
}

describe('useVehicleOperations confirmed feedback', () => {
  it('does not show check-in vehicle/count/credit changes before Worker confirmation', async () => {
    const deferred = createDeferred<any>();
    vi.mocked(vehicleService.checkInVehicle).mockReturnValue(deferred.promise);
    const plate = 'س ج ط 1 2 3 4';
    const { result } = renderOperations(createGarage());

    let operation!: Promise<string | null>;
    act(() => {
      operation = result.current.handleCheckIn('hourly', plate);
    });

    expect(result.current.isLoading).toBe(true);
    expect(result.current.garage?.carsInside).toBe(0);
    expect(result.current.garage?.credits).toBe(5);
    // PR-U: newPlateNumber no longer exists in the hook (moved to RegistrationCard).
    // The plate is passed as a parameter to handleCheckIn.

    await act(async () => {
      deferred.resolve({
        success: true,
        data: {
          vehicle: {
            plateNumber: plate,
            plateNumberRaw: 'سجط1234',
            type: 'hourly',
            entryTime: '2026-10-30T18:00:00.000Z',
            isSubscriber: false,
          },
          carsInside: 1,
          dailyCount: 1,
          lastTransactionDate: '2026-10-30',
          credits: 4,
        },
      });
      await operation;
    });

    expect(result.current.isLoading).toBe(false);
    // PR2 (2026-11-23): the local vehicles cache is gone — the Worker-confirmed
    // GARAGE counters are the feedback surface now (carsInside/credits below).
    expect(result.current.garage?.carsInside).toBe(1);
    expect(result.current.garage?.credits).toBe(4);
    expect(result.current.garage?.todayCount).toBe(1);
    expect(result.current.garage?.lastTransactionDate).toBe('2026-10-30');
  });

  it('does not show checkout vehicle/count/revenue changes before Worker confirmation', async () => {
    const insideVehicle = {
      id: 'سجط1234',
      plateNumber: 'س ج ط 1 2 3 4',
      plateNumberRaw: 'سجط1234',
      garageId: 'garage_confirmed_feedback',
      type: 'hourly',
      status: 'inside',
      entryTime: new Date('2026-10-30T17:00:00.000Z'),
    } as Vehicle;
    const deferred = createDeferred<any>();
    vi.mocked(vehicleService.checkOutVehicle).mockReturnValue(deferred.promise);
    const { result } = renderOperations(
      createGarage({ carsInside: 1, todayCount: 1, todayRevenue: 10, totalVehiclesOut: 0, totalRevenue: 100 }),
    );

    act(() => {
      result.current.setSelectedVehicle(insideVehicle);
    });

    let operation!: Promise<void>;
    act(() => {
      operation = result.current.confirmCheckOut(insideVehicle);
    });

    expect(result.current.isLoading).toBe(true);
    expect(result.current.garage?.carsInside).toBe(1);
    expect(result.current.garage?.todayRevenue).toBe(10);
    expect(result.current.garage?.totalVehiclesOut).toBe(0);
    expect(result.current.garage?.totalRevenue).toBe(100);
    expect(result.current.selectedVehicle).toEqual(insideVehicle);

    await act(async () => {
      deferred.resolve({
        success: true,
        cost: 15,
        carsInside: 0,
        totalVehiclesOut: 1,
        todayRevenue: 15,
        totalRevenue: 105,
        todayCount: 0,
        lastTransactionDate: '2026-10-30',
      });
      await operation;
    });

    expect(result.current.isLoading).toBe(false);
    expect(result.current.garage?.carsInside).toBe(0);
    expect(result.current.garage?.todayRevenue).toBe(15);
    expect(result.current.garage?.totalVehiclesOut).toBe(1);
    expect(result.current.garage?.totalRevenue).toBe(105);
    expect(result.current.selectedVehicle).toBeNull();
  });

  it('accepts a same-tick setSelectedVehicle + confirm without a render flush (owner bug report 2026-12-10)', async () => {
    // Production fires setSelectedVehicle(v) and confirmCheckOut(v) in the
    // SAME synchronous tick from the receipt's confirm button. The hook
    // used to read overlay.selectedVehicle from the previous render's
    // closure (still null) and silently return — the owner had to repeat
    // the whole checkout three times. The vehicle must travel as an
    // argument, not through state, so this exact pattern has to work.
    const insideVehicle = {
      id: 'سجط1234',
      plateNumber: 'س ج ط 1 2 3 4',
      plateNumberRaw: 'سجط1234',
      garageId: 'garage_confirmed_feedback',
      type: 'hourly',
      status: 'inside',
      entryTime: new Date('2026-10-30T17:00:00.000Z'),
    } as Vehicle;
    vi.mocked(vehicleService.checkOutVehicle).mockResolvedValue({
      success: true,
      cost: 15,
      carsInside: 0,
      totalVehiclesOut: 1,
      todayRevenue: 15,
      totalRevenue: 105,
      todayCount: 0,
      lastTransactionDate: '2026-10-30',
    } as any);
    const { result } = renderOperations(createGarage({ carsInside: 1 }));

    await act(async () => {
      result.current.setSelectedVehicle(insideVehicle);
      await result.current.confirmCheckOut(insideVehicle);
    });

    expect(vehicleService.checkOutVehicle).toHaveBeenCalledTimes(1);
    expect(vehicleService.checkOutVehicle).toHaveBeenCalledWith(
      'garage_confirmed_feedback',
      insideVehicle.id,
      expect.any(String),
    );
    expect(result.current.selectedVehicle).toBeNull();
  });

  it('plays the delete tone only after the Worker confirms (owner bug report 2026-12-05)', async () => {
    // The old flow played the success tone at SUBMIT and closed the receipt
    // instantly — a failed delete had already announced success. The tone
    // and the dismissal must both happen on the confirmed path only.
    const insideVehicle = {
      id: '\u0633\u062c\u06371234',
      plateNumber: '\u0633 \u062c \u0637 1 2 3 4',
      plateNumberRaw: '\u0633\u062c\u06371234',
      garageId: 'garage_confirmed_feedback',
      type: 'hourly',
      status: 'inside',
      entryTime: new Date('2026-10-30T17:00:00.000Z'),
      enteredByEntityId: 'garage_confirmed_feedback',
      enteredByRole: 'garage',
    } as unknown as Vehicle;
    const deferred = createDeferred<any>();
    vi.mocked(vehicleService.deleteVehicle).mockReturnValue(deferred.promise);
    const { result, showToast } = renderOperations(createGarage({ carsInside: 1 }));

    act(() => {
      result.current.setSelectedVehicle(insideVehicle);
    });

    let operation!: Promise<void>;
    act(() => {
      operation = result.current.handleDeleteVehicle(insideVehicle);
    });

    // In-flight: no tone yet, and the receipt stays open (visibly busy).
    expect(result.current.isLoading).toBe(true);
    expect(soundManager.play).not.toHaveBeenCalledWith('checkOut');
    expect(result.current.selectedVehicle).toEqual(insideVehicle);
    // Owner bug report 2026-12-10: the delete flow must not fire a progress
    // toast — the inline loading strip is the single progress indicator, so
    // the screen never shows two "working on it" messages for one operation.
    expect(showToast).not.toHaveBeenCalled();

    await act(async () => {
      deferred.resolve(true);
      await operation;
    });

    // Confirmed: NOW the tone fires and the receipt is dismissed.
    expect(result.current.isLoading).toBe(false);
    expect(soundManager.play).toHaveBeenCalledWith('checkOut');
    expect(result.current.selectedVehicle).toBeNull();
  });

  it('keeps the receipt open when the delete fails so the worker can retry in place (owner bug report 2026-12-05)', async () => {
    const insideVehicle = {
      id: '\u0633\u062c\u06371234',
      plateNumber: '\u0633 \u062c \u0637 1 2 3 4',
      plateNumberRaw: '\u0633\u062c\u06371234',
      garageId: 'garage_confirmed_feedback',
      type: 'hourly',
      status: 'inside',
      entryTime: new Date('2026-10-30T17:00:00.000Z'),
      enteredByEntityId: 'garage_confirmed_feedback',
      enteredByRole: 'garage',
    } as unknown as Vehicle;
    vi.mocked(vehicleService.deleteVehicle).mockRejectedValue(new Error('NETWORK_ERROR'));
    const { result } = renderOperations(createGarage({ carsInside: 1 }));

    act(() => {
      result.current.setSelectedVehicle(insideVehicle);
    });

    await act(async () => {
      await result.current.handleDeleteVehicle(insideVehicle);
    });

    expect(result.current.isLoading).toBe(false);
    // Failed delete: no tone, no dismissal — the receipt stays for a retry.
    expect(soundManager.play).not.toHaveBeenCalledWith('checkOut');
    expect(result.current.selectedVehicle).toEqual(insideVehicle);
  });

  it('restores the plate when a check-in is swallowed by the transaction lock (owner bug report 2026-12-05)', async () => {
    // A lock-swallowed tap used to return null — the same value as success —
    // so RegistrationCard cleared the plate and the swallowed tap looked
    // exactly like a completed check-in that never reached the server.
    const deferred = createDeferred<any>();
    vi.mocked(vehicleService.checkInVehicle).mockReturnValue(deferred.promise);
    const { result } = renderOperations(createGarage());

    let first!: Promise<string | null>;
    act(() => {
      first = result.current.handleCheckIn('hourly', '\u0633 \u062c \u0637 1 1 1 1');
    });
    expect(result.current.isLoading).toBe(true);

    // Second tap while the first is in flight (lock active) — it must be
    // RESTORED, not silently cleared like a success.
    let second: string | null = null;
    await act(async () => {
      second = await result.current.handleCheckIn('hourly', '\u0633 \u062c \u0637 2 2 2 2');
    });
    expect(second).toBe(formatPlateNumber('\u0633 \u062c \u0637 2 2 2 2'));
    expect(vehicleService.checkInVehicle).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve({
        success: true,
        data: {
          vehicle: { plateNumberRaw: '\u0633\u062c\u06371111', plateNumber: '\u0633 \u062c \u0637 1 1 1 1', type: 'hourly', entryTime: '2026-10-30T18:00:00.000Z', isSubscriber: false },
          carsInside: 1,
          credits: 4,
        },
      });
      await first;
    });
  });
});
