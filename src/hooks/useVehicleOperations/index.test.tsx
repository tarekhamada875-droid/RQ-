import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useVehicleOperations } from './index';
import { formatPlateNumber } from '../../utils/plates';

const mocks = vi.hoisted(() => ({
  withAsyncLock: vi.fn(),
  checkInVehicle: vi.fn(),
  showToast: vi.fn(),
  play: vi.fn(),
  releaseTransactionLock: vi.fn(async () => {})
}));

vi.mock('./asyncLock', () => ({ withAsyncLock: mocks.withAsyncLock }));
vi.mock('../../offline/localVehicleService', () => ({
  localVehicleService: { checkInVehicle: mocks.checkInVehicle }
}));
vi.mock('../../utils/sounds', () => ({ soundManager: { play: mocks.play } }));
vi.mock('../serverTimeContext', () => ({ useServerTimeGetNow: () => () => 123 }));
vi.mock('./useTransactionLock', () => ({
  useTransactionLock: () => ({
    isTransactionLocked: () => false,
    acquireTransactionLock: vi.fn(),
    releaseTransactionLock: mocks.releaseTransactionLock
  })
}));
vi.mock('./useVehicleOverlayState', () => ({
  useVehicleOverlayState: () => ({
    isLoading: false,
    setIsLoading: vi.fn(),
    setLoadingType: vi.fn(),
    selectedVehicle: null,
    setSelectedVehicle: vi.fn()
  })
}));
vi.mock('./useKnownInsideVehicles', () => ({
  useKnownInsideVehicles: () => ({
    knownInside: [],
    markCheckedIn: vi.fn(),
    markLeft: vi.fn()
  })
}));

describe('useVehicleOperations check-in lock errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.withAsyncLock.mockRejectedValue(new Error('Operation already in progress'));
  });

  it('restores the formatted plate when a duplicate operation is rejected', async () => {
    const { result } = renderHook(() => useVehicleOperations({
      garage: { id: 'garage-1' } as any,
      isOnline: true,
      showToast: mocks.showToast,
      closeKeyboard: vi.fn()
    }));

    let restored: string | null = null;
    await act(async () => {
      restored = await result.current.handleCheckIn('hourly', 'س5');
    });

    expect(restored).toBe(formatPlateNumber('س5'));
  });
});
