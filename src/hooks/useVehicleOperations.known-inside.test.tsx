import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { Garage, Vehicle } from '../types';
import { vehicleService } from '../services';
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
    id: 'garage_known_inside',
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

describe('useVehicleOperations known-inside echo (owner perf plan 2026-12-01)', () => {
  it('adds the Worker-confirmed vehicle to the echo on check-in success', async () => {
    const deferred = createDeferred<any>();
    vi.mocked(vehicleService.checkInVehicle).mockReturnValue(deferred.promise);
    const { result } = renderOperations(createGarage());

    expect(result.current.knownInsideVehicles).toEqual([]);

    let operation!: Promise<string | null>;
    act(() => {
      operation = result.current.handleCheckIn('hourly', 'س ج ط 1 2 3 4');
    });

    await act(async () => {
      deferred.resolve({
        success: true,
        data: {
          vehicle: {
            plateNumberRaw: 'سجط1234',
            plateNumber: 'س ج ط 1 2 3 4',
            type: 'hourly',
            entryTime: '2026-11-30T18:00:00.000Z',
            isSubscriber: false,
          },
          carsInside: 1,
          credits: 4,
        },
      });
      await operation;
    });

    expect(result.current.knownInsideVehicles).toHaveLength(1);
    const echoed = result.current.knownInsideVehicles[0];
    // The echo is keyed like the vehicle doc: id IS the normalized plate raw.
    expect(echoed.id).toBe('سجط1234');
    expect(echoed.plateNumberRaw).toBe('سجط1234');
    expect(echoed.status).toBe('inside');
    expect(echoed.type).toBe('hourly');
    expect(echoed.entryTime).toBe('2026-11-30T18:00:00.000Z'); // server value, not a local guess
    expect(echoed.garageId).toBe('garage_known_inside');
  });

  it('does not add to the echo when the check-in fails with a retryable error', async () => {
    vi.mocked(vehicleService.checkInVehicle).mockRejectedValue(new Error('NETWORK_TIMEOUT'));
    const { result, showToast } = renderOperations(createGarage());

    await act(async () => {
      await result.current.handleCheckIn('hourly', 'س ج ط 1 2 3 4');
    });

    expect(showToast).toHaveBeenCalled();
    expect(result.current.knownInsideVehicles).toEqual([]);
  });

  it('does not add to the echo when the Worker rejects as already-inside without a payload', async () => {
    // The server's conflict message is the mapped Arabic text (routes/helpers);
    // without a conflict payload there is no authoritative entry data
    // (entryTime) — the plate clears and the next typing of the plate falls
    // back to the normal server lookup instead of trusting a locally
    // fabricated vehicle.
    vi.mocked(vehicleService.checkInVehicle).mockRejectedValue(new Error('هذه السيارة موجودة بالفعل بالداخل'));
    const { result, showToast } = renderOperations(createGarage());

    let restore!: string | null;
    await act(async () => {
      restore = await result.current.handleCheckIn('hourly', 'س ج ط 1 2 3 4');
    });

    expect(showToast).toHaveBeenCalledWith('هذه السيارة موجودة بالفعل بالداخل', 'error');
    expect(restore).toBeNull();
    expect(result.current.knownInsideVehicles).toEqual([]);
  });

  it('learns the echo from the ALREADY_INSIDE conflict payload and keeps the plate (409-learn)', async () => {
    // 409-learn (owner DevTools find 2026-12-01): the Worker's conflict body
    // carries the existing vehicle with authoritative entryTime — the echo
    // learns it and the plate is KEPT so RegistrationCard's restore flips
    // the action area to the red checkout button instead of dead-ending on
    // a toast with an empty keyboard.
    vi.mocked(vehicleService.checkInVehicle).mockResolvedValue({
      success: false,
      error: 'هذه السيارة موجودة بالفعل بالداخل',
      envelope: {
        vehicle: {
          id: 'سجط1234',
          plateNumberRaw: 'سجط1234',
          plateNumber: 'س ج ط 1 2 3 4',
          type: 'hourly',
          status: 'inside',
          entryTime: '2026-11-30T18:00:00.000Z',
          isSubscriber: false,
        },
      },
    } as any);
    const { result, showToast } = renderOperations(createGarage());

    let restore!: string | null;
    await act(async () => {
      restore = await result.current.handleCheckIn('hourly', 'س ج ط 1 2 3 4');
    });

    expect(showToast).toHaveBeenCalledWith('هذه السيارة موجودة بالفعل بالداخل', 'error');
    expect(restore).not.toBeNull(); // plate kept — red checkout takes over
    expect(result.current.knownInsideVehicles).toHaveLength(1);
    const echoed = result.current.knownInsideVehicles[0];
    expect(echoed.plateNumberRaw).toBe('سجط1234');
    expect(echoed.status).toBe('inside');
    expect(echoed.entryTime).toBe('2026-11-30T18:00:00.000Z'); // server value, not a local guess
    expect(echoed.garageId).toBe('garage_known_inside');
  });

  it('removes the vehicle from the echo on confirmed check-out', async () => {
    const insideVehicle = {
      id: 'سجط1234',
      plateNumber: 'س ج ط 1 2 3 4',
      plateNumberRaw: 'سجط1234',
      garageId: 'garage_known_inside',
      type: 'hourly',
      status: 'inside',
      entryTime: new Date('2026-11-30T17:00:00.000Z'),
    } as Vehicle;
    const deferred = createDeferred<any>();
    vi.mocked(vehicleService.checkOutVehicle).mockReturnValue(deferred.promise);
    const { result } = renderOperations(createGarage());

    act(() => {
      result.current.setSelectedVehicle(insideVehicle);
    });

    let operation!: Promise<void>;
    act(() => {
      operation = result.current.confirmCheckOut(insideVehicle);
    });

    await act(async () => {
      deferred.resolve({ success: true, cost: 15, carsInside: 0 });
      await operation;
    });

    expect(result.current.knownInsideVehicles).toEqual([]);
  }, 20000); // check-in + check-out, each behind the 3s transaction-lock floor

  it('keeps the echo entry when the check-out fails (car is still inside)', async () => {
    // Seed the echo with a Worker-confirmed check-in first — a failed
    // checkout must not clear a car that never actually left.
    const inDeferred = createDeferred<any>();
    vi.mocked(vehicleService.checkInVehicle).mockReturnValue(inDeferred.promise);
    const { result } = renderOperations(createGarage());

    let checkin!: Promise<string | null>;
    act(() => {
      checkin = result.current.handleCheckIn('hourly', 'س ج ط 1 2 3 4');
    });
    await act(async () => {
      inDeferred.resolve({
        success: true,
        data: {
          vehicle: {
            plateNumberRaw: 'سجط1234',
            plateNumber: 'س ج ط 1 2 3 4',
            type: 'hourly',
            entryTime: '2026-11-30T17:00:00.000Z',
          },
        },
      });
      await checkin;
    });
    expect(result.current.knownInsideVehicles).toHaveLength(1);

    vi.mocked(vehicleService.checkOutVehicle).mockRejectedValue(new Error('NETWORK_TIMEOUT'));
    act(() => {
      result.current.setSelectedVehicle(result.current.knownInsideVehicles[0]);
    });

    await act(async () => {
      await result.current.confirmCheckOut(result.current.knownInsideVehicles[0]);
    });

    // The receipt stays mounted on transport errors (selectedVehicle kept)
    // and the echo is untouched — the car never actually left.
    expect(result.current.selectedVehicle).not.toBeNull();
    expect(result.current.knownInsideVehicles).toHaveLength(1);
  }, 20000); // two operations × the 3s transaction-lock floor

  it('clears the echo when checkout rejects ALREADY_OUTSIDE (car left on another device)', async () => {
    // 409-learn mirror: the checkout conflict means the car left elsewhere —
    // the stale echo entry must be dropped so retyping the plate cannot
    // flash the red checkout button again, and the modal closes (retrying
    // checkout is pointless).
    const inDeferred = createDeferred<any>();
    vi.mocked(vehicleService.checkInVehicle).mockReturnValue(inDeferred.promise);
    const { result, showToast } = renderOperations(createGarage({ carsInside: 1 }));

    let checkin!: Promise<string | null>;
    act(() => {
      checkin = result.current.handleCheckIn('hourly', 'س ج ط 1 2 3 4');
    });
    await act(async () => {
      inDeferred.resolve({
        success: true,
        data: {
          vehicle: {
            plateNumberRaw: 'سجط1234',
            plateNumber: 'س ج ط 1 2 3 4',
            type: 'hourly',
            entryTime: '2026-11-30T17:00:00.000Z',
          },
        },
      });
      await checkin;
    });
    expect(result.current.knownInsideVehicles).toHaveLength(1);

    vi.mocked(vehicleService.checkOutVehicle).mockResolvedValue({ success: false, error: 'تم تسجيل خروج هذه السيارة بالفعل' } as any);
    act(() => {
      result.current.setSelectedVehicle(result.current.knownInsideVehicles[0]);
    });

    const vehicleForCheckout = result.current.knownInsideVehicles[0];
    await act(async () => {
      await result.current.confirmCheckOut(vehicleForCheckout);
    });

    expect(showToast).toHaveBeenCalledWith('تم تسجيل خروج هذه السيارة بالفعل', 'error');
    expect(result.current.knownInsideVehicles).toEqual([]);
  }, 20000); // two operations × the 3s transaction-lock floor

  it('removes an inside vehicle from the echo on confirmed delete', async () => {
    const insideVehicle = {
      id: 'سجط1234',
      plateNumberRaw: 'سجط1234',
      garageId: 'garage_known_inside',
      type: 'hourly',
      status: 'inside',
      entryTime: new Date('2026-11-30T17:00:00.000Z'),
      enteredByEntityId: 'garage_known_inside',
      enteredByRole: 'garage',
    } as Vehicle;
    vi.mocked(vehicleService.deleteVehicle).mockResolvedValue(true as any);
    const { result } = renderOperations(
      createGarage({ carsInside: 1 }),
    );

    act(() => {
      result.current.setSelectedVehicle(insideVehicle);
    });

    await act(async () => {
      await result.current.handleDeleteVehicle(insideVehicle);
    });

    expect(result.current.knownInsideVehicles).toEqual([]);
  }, 15000); // one operation behind the 3s transaction-lock floor
});
