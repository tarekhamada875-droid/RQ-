import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Delegate } from '../types';
import {
  createBaseProps,
  dashboardResponse,
  getServiceMocks,
  makeDelegate,
  useGarageSync,
} from './useGarageSync.testUtils';

const serviceMocks = getServiceMocks();

describe('useGarageSync Delegate dashboard polling (FE-003)', () => {
  it('waits for the server session claim before loading or polling delegate data', async () => {
    serviceMocks.getDashboardData.mockResolvedValue(
      dashboardResponse({ id: 'delegate-1', name: 'Ready delegate' })
    );
    const baseProps = { ...createBaseProps(), isSessionReady: false };
    const { rerender, unmount } = renderHook(
      ({ isSessionReady }: { isSessionReady: boolean }) => useGarageSync({
        ...baseProps,
        isSessionReady,
        delegate: makeDelegate({ id: 'delegate-1', name: 'Initial delegate' })
      }),
      { initialProps: { isSessionReady: false } }
    );

    expect(serviceMocks.getDashboardData).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(serviceMocks.getDashboardData).not.toHaveBeenCalled();

    rerender({ isSessionReady: true });
    await act(async () => {
      await Promise.resolve();
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);
    expect(serviceMocks.getDashboardData).toHaveBeenCalledWith('delegate-1');
    unmount();
  });

  it('does not reload when a response replaces the delegate object but keeps the same ID', async () => {
    const refreshedDelegate = { id: 'delegate-1', name: 'Refreshed delegate' };
    serviceMocks.getDashboardData
      .mockResolvedValueOnce(dashboardResponse(refreshedDelegate))
      .mockImplementationOnce(() => new Promise(() => {}));

    const baseProps = createBaseProps();
    const { result, unmount } = renderHook(() => {
      const [delegate, setDelegate] = useState<Delegate | null>(makeDelegate({ id: 'delegate-1', name: 'Initial delegate' }));
      const sync = useGarageSync({ ...baseProps, delegate, setDelegate });
      return { delegate, sync };
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.delegate).toBe(refreshedDelegate);
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('polls at 180-second intervals and only the active delegate ID after a switch', async () => {
    const responses = {
      'delegate-1': { id: 'delegate-1', name: 'First delegate from server' },
      'delegate-2': { id: 'delegate-2', name: 'Second delegate from server' }
    };
    serviceMocks.getDashboardData.mockImplementation(async (delegateId: keyof typeof responses) =>
      dashboardResponse(responses[delegateId])
    );

    const baseProps = createBaseProps();
    const { result, unmount } = renderHook(() => {
      const [delegate, setDelegate] = useState<Delegate | null>(makeDelegate({ id: 'delegate-1', name: 'Initial delegate' }));
      const sync = useGarageSync({ ...baseProps, delegate, setDelegate });
      return { delegate, setDelegate, sync };
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(2);
    expect(serviceMocks.getDashboardData.mock.calls.every(([delegateId]) => delegateId === 'delegate-1')).toBe(true);

    act(() => result.current.setDelegate(makeDelegate({ id: 'delegate-2', name: 'Switched delegate' })));
    await act(async () => {
      await Promise.resolve();
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(3);
    expect(serviceMocks.getDashboardData.mock.calls[2][0]).toBe('delegate-2');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(4);
    expect(serviceMocks.getDashboardData.mock.calls.filter(([delegateId]) => delegateId === 'delegate-1')).toHaveLength(2);
    expect(serviceMocks.getDashboardData.mock.calls.filter(([delegateId]) => delegateId === 'delegate-2')).toHaveLength(2);
    unmount();
  });

  it('pauses dashboard polling while the document is hidden and refreshes when visible', async () => {
    serviceMocks.getDashboardData.mockResolvedValue(
      dashboardResponse({ id: 'delegate-1', name: 'Visible delegate' })
    );
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const { unmount } = renderHook(() => useGarageSync({
      ...createBaseProps(),
      delegate: makeDelegate({ id: 'delegate-1', name: 'Initial delegate' })
    }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('ignores a dashboard response that resolves after unmount', async () => {
    let resolveDashboard: (value: ReturnType<typeof dashboardResponse>) => void = () => {};
    serviceMocks.getDashboardData.mockImplementation(() => new Promise((resolve) => {
      resolveDashboard = resolve;
    }));

    const baseProps = createBaseProps();
    const setDelegate = vi.fn();
    const { unmount } = renderHook(() => useGarageSync({
      ...baseProps,
      delegate: makeDelegate({ id: 'delegate-1', name: 'Initial delegate' }),
      setDelegate
    }));

    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);
    unmount();

    await act(async () => {
      resolveDashboard(dashboardResponse({ id: 'delegate-1', name: 'Late response' }));
      await Promise.resolve();
    });

    expect(setDelegate).not.toHaveBeenCalled();
  });

  it('does not overlap dashboard polls while an earlier request is still pending', async () => {
    let resolveInitial!: (value: ReturnType<typeof dashboardResponse>) => void;
    serviceMocks.getDashboardData
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveInitial = resolve;
      }))
      .mockResolvedValue(dashboardResponse({ id: 'delegate-1', name: 'Latest delegate' }));

    const { unmount } = renderHook(() => useGarageSync({
      ...createBaseProps(),
      delegate: makeDelegate({ id: 'delegate-1', name: 'Initial delegate' })
    }));

    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveInitial(dashboardResponse({ id: 'delegate-1', name: 'Initial response' }));
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });

    expect(serviceMocks.getDashboardData).toHaveBeenCalledTimes(2);
    unmount();
  });

});
