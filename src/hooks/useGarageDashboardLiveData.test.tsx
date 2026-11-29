import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGarageDashboardLiveData } from './useGarageDashboardLiveData';

const serviceMocks = vi.hoisted(() => ({
  subscribeToSubscribers: vi.fn(),
}));

vi.mock('../services', () => ({
  garageService: serviceMocks,
  garageDeletionService: serviceMocks,
  vehicleService: serviceMocks,
  delegateService: serviceMocks,
  adminService: serviceMocks,
  authService: serviceMocks,
}));

const createSubscriber = (id: string) => ({
  id,
  garageId: 'garage-1',
  plateNumber: `Plate ${id}`,
  endDate: '2026-10-18',
});

const baseOptions = {
  garageId: 'garage-1',
  isAuthenticated: true,
  shouldSubscribeToSubscribers: true,
};

beforeEach(() => {
  vi.useFakeTimers();
  serviceMocks.subscribeToSubscribers.mockReset();
  serviceMocks.subscribeToSubscribers.mockImplementation(() => vi.fn());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useGarageDashboardLiveData (on-demand subscriber listener)', () => {
  it('unsubscribes the subscriber listener when the dashboard no longer needs its badge data', () => {
    const unsubscribeSubscribers = vi.fn();
    serviceMocks.subscribeToSubscribers.mockReturnValue(unsubscribeSubscribers);

    const { rerender, unmount } = renderHook(
      (options) => useGarageDashboardLiveData(options),
      { initialProps: baseOptions },
    );

    rerender({ ...baseOptions, shouldSubscribeToSubscribers: false });
    expect(unsubscribeSubscribers).toHaveBeenCalledTimes(1);
    expect(serviceMocks.subscribeToSubscribers).toHaveBeenCalledTimes(1);

    unmount();
    expect(unsubscribeSubscribers).toHaveBeenCalledTimes(1);
  });

  it('does not accept callbacks from a previous garage after switching garages (subscriber path)', () => {
    const subscriberCallbacks: Array<(subscribers: any[], page: any) => void> = [];
    serviceMocks.subscribeToSubscribers.mockImplementation((_garageId, callback) => {
      subscriberCallbacks.push(callback);
      return vi.fn();
    });
    const { result, rerender, unmount } = renderHook(
      (options) => useGarageDashboardLiveData(options),
      { initialProps: baseOptions },
    );

    rerender({ ...baseOptions, garageId: 'garage-2' });

    act(() => {
      subscriberCallbacks[0]([createSubscriber('stale')], { lastDoc: { id: 'old-cursor' }, hasMore: true });
      subscriberCallbacks[1]([{ ...createSubscriber('current'), garageId: 'garage-2' }], {
        lastDoc: { id: 'new-cursor' },
        hasMore: false,
      });
    });

    expect(result.current.subscriberPage).toMatchObject({
      garageId: 'garage-2',
      subscribers: [{ id: 'current', garageId: 'garage-2' }],
      lastDoc: { id: 'new-cursor' },
      hasSnapshot: true,
    });
    unmount();
  });
});
