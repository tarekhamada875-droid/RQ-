import { act, renderHook, waitFor } from '@testing-library/react';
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

describe('useGarageSync pagination and refresh behavior (FE-003)', () => {
  it('ignores a pagination response from an earlier dashboard generation after switching away and back', async () => {
    const firstDelegateResponse = {
      ...dashboardResponse({ id: 'delegate-1', name: 'First delegate' }),
      garages: [{ id: 'first-delegate-garage' }],
      pagination: {
        createdGarages: { hasMore: true, nextCursor: 'created-cursor' },
        referredGarages: { hasMore: false, nextCursor: null }
      }
    };
    serviceMocks.getDashboardData.mockImplementation(async (delegateId: string) =>
      delegateId === 'delegate-1'
        ? firstDelegateResponse
        : dashboardResponse({ id: delegateId, name: 'Other delegate' })
    );

    let resolveOldPage!: (value: { garages: any[]; hasMore: boolean; nextCursor: string | null }) => void;
    serviceMocks.getDashboardDataPage.mockImplementationOnce(() => new Promise((resolve) => {
      resolveOldPage = resolve;
    }));

    const baseProps = createBaseProps();
    const { result, unmount } = renderHook(() => {
      const [delegate, setDelegate] = useState<Delegate | null>(makeDelegate({ id: 'delegate-1', name: 'First delegate' }));
      const sync = useGarageSync({ ...baseProps, delegate, setDelegate });
      return { delegate, setDelegate, sync };
    });

    await act(async () => {
      await Promise.resolve();
    });
    let loadingPromise!: Promise<void>;
    act(() => {
      loadingPromise = result.current.sync.loadMoreDelegateGarages();
    });
    expect(serviceMocks.getDashboardDataPage).toHaveBeenCalledTimes(1);

    act(() => result.current.setDelegate(makeDelegate({ id: 'delegate-2', name: 'Other delegate' })));
    await act(async () => {
      await Promise.resolve();
    });
    act(() => result.current.setDelegate(makeDelegate({ id: 'delegate-1', name: 'First delegate again' })));
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      resolveOldPage({
        garages: [{ id: 'stale-page-garage' }],
        hasMore: false,
        nextCursor: null
      });
      await loadingPromise;
    });

    expect(result.current.sync.allGarages.map((garage: any) => garage.id)).toEqual(['first-delegate-garage']);
    expect(serviceMocks.getDashboardDataPage).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('loads only created and referred garage continuations when requested', async () => {
    vi.useRealTimers();
    const initial = {
      delegate: makeDelegate({ id: 'delegate-1', name: 'Delegate' }),
      garages: [{ id: 'garage-1' }],
      pagination: {
        createdGarages: { hasMore: true, nextCursor: 'created-cursor' },
        referredGarages: { hasMore: true, nextCursor: 'referred-cursor' }
      }
    };
    serviceMocks.getDashboardData.mockResolvedValue(initial);
    serviceMocks.getDashboardDataPage.mockImplementation(async (_id: string, section: string) => ({
      garages: [{ id: `${section}-garage-2` }],
      hasMore: false,
      nextCursor: null
    }));

    const { result, unmount } = renderHook(() => useGarageSync({
      ...createBaseProps(),
      delegate: initial.delegate
    }));
    await waitFor(() => expect(result.current.allGarages).toEqual(initial.garages));
    expect(serviceMocks.getDashboardDataPage).not.toHaveBeenCalled();

    act(() => { void result.current.loadMoreDelegateGarages(); });
    await waitFor(() => expect(result.current.allGarages).toHaveLength(3));
    expect(serviceMocks.getDashboardDataPage).toHaveBeenNthCalledWith(1, 'delegate-1', 'createdGarages', 'created-cursor');
    expect(serviceMocks.getDashboardDataPage).toHaveBeenNthCalledWith(2, 'delegate-1', 'referredGarages', 'referred-cursor');
    expect(result.current.allGarages.map((garage: any) => garage.id)).toEqual(['garage-1', 'createdGarages-garage-2', 'referredGarages-garage-2']);
    expect(result.current.delegatePagination.createdGarages.hasMore).toBe(false);
    expect(serviceMocks.getDashboardDataPage.mock.calls.every(([, section]) => section !== 'requests')).toBe(true);
    unmount();
  });

  // Test removed (2026-11-15): the subscribeToTodayTransactions listener was
  // removed from useGarageSync. The reports view now manages its own on-demand
  // listener. Error handling for unavailable activity logs moved to the
  // reports view's local useEffect.

  it('loads bounded Admin garage and delegate pages without reading recharge-request history', async () => {
    vi.useRealTimers();
    serviceMocks.getAdminGaragesPage
      .mockResolvedValueOnce({ garages: [{ id: 'garage-1' }], lastDoc: 'garage-cursor', hasMore: true })
      .mockResolvedValueOnce({ garages: [{ id: 'garage-2' }], lastDoc: null, hasMore: false });
    serviceMocks.getAdminDelegatesPage.mockResolvedValue({ delegates: [{ id: 'delegate-1' }], lastDoc: null, hasMore: false });

    const { result, unmount } = renderHook(() => useGarageSync({
      ...createBaseProps(),
      isSessionReady: true,
      view: 'admin_dashboard'
    }));

    await waitFor(() => expect(result.current.allGarages).toEqual([{ id: 'garage-1' }]));
    expect(serviceMocks.getAdminGaragesPage).toHaveBeenCalledWith(50, null);
    expect(serviceMocks.getAdminDelegatesPage).toHaveBeenCalledWith(50, null);
    expect(serviceMocks.getAdminRechargeRequestsPage).not.toHaveBeenCalled();
    expect(serviceMocks.subscribeToPendingRechargeRequests).not.toHaveBeenCalled();
    expect(result.current.adminGarageHasMore).toBe(true);

    act(() => { void result.current.loadMoreAdminGarages(); });
    await waitFor(() => expect(result.current.allGarages).toHaveLength(2));
    expect(serviceMocks.getAdminGaragesPage).toHaveBeenLastCalledWith(50, 'garage-cursor');
    expect(result.current.allGarages).toEqual([{ id: 'garage-1' }, { id: 'garage-2' }]);
    expect(result.current.adminGarageHasMore).toBe(false);
    unmount();
  });

  it('ignores an older admin page when a refresh resets pagination during an in-flight request', async () => {
    vi.useRealTimers();
    let resolveOldPage!: (page: { garages: any[]; lastDoc: string; hasMore: boolean }) => void;
    const oldPage = new Promise<{ garages: any[]; lastDoc: string; hasMore: boolean }>((resolve) => {
      resolveOldPage = resolve;
    });
    let firstPageCall = 0;
    serviceMocks.getAdminGaragesPage.mockImplementation((_limit: number, cursor: unknown) => {
      if (cursor === null) {
        firstPageCall += 1;
        return Promise.resolve(firstPageCall === 1
          ? { garages: [{ id: 'garage-before-refresh' }], lastDoc: 'cursor-before-refresh', hasMore: true }
          : { garages: [{ id: 'garage-after-refresh' }], lastDoc: 'cursor-after-refresh', hasMore: true });
      }
      if (cursor === 'cursor-before-refresh') return oldPage;
      if (cursor === 'cursor-after-refresh') {
        return Promise.resolve({ garages: [{ id: 'garage-next-page' }], lastDoc: null, hasMore: false });
      }
      return Promise.resolve({ garages: [], lastDoc: null, hasMore: false });
    });
    serviceMocks.getAdminDelegatesPage.mockResolvedValue({ delegates: [], lastDoc: null, hasMore: false });

    const { result, unmount } = renderHook(() => useGarageSync({
      ...createBaseProps(),
      isSessionReady: true,
      view: 'admin_dashboard',
    }));

    await waitFor(() => expect(result.current.allGarages).toEqual([{ id: 'garage-before-refresh' }]));
    act(() => { void result.current.loadMoreAdminGarages(); });
    await waitFor(() => expect(serviceMocks.getAdminGaragesPage).toHaveBeenCalledWith(50, 'cursor-before-refresh'));

    await act(async () => {
      await result.current.refreshAdminLists();
    });
    expect(result.current.allGarages).toEqual([{ id: 'garage-after-refresh' }]);

    await act(async () => {
      resolveOldPage({ garages: [{ id: 'garage-stale-page' }], lastDoc: 'stale-cursor', hasMore: true });
      await oldPage;
    });
    expect(result.current.allGarages).toEqual([{ id: 'garage-after-refresh' }]);

    act(() => { void result.current.loadMoreAdminGarages(); });
    await waitFor(() => expect(serviceMocks.getAdminGaragesPage).toHaveBeenCalledWith(50, 'cursor-after-refresh'));
    await waitFor(() => expect(result.current.allGarages).toEqual([
      { id: 'garage-after-refresh' },
      { id: 'garage-next-page' },
    ]));
    unmount();
  });


  it('uses refreshed first-page cursors after a delegate dashboard poll', async () => {
    const firstResponse = {
      ...dashboardResponse({ id: 'delegate-1', name: 'Delegate' }),
      pagination: {
        createdGarages: { hasMore: true, nextCursor: 'created-cursor-old' },
        referredGarages: { hasMore: false, nextCursor: null },
      },
      garages: [{ id: 'garage-1' }],
    };
    const refreshedResponse = {
      ...firstResponse,
      pagination: {
        createdGarages: { hasMore: true, nextCursor: 'created-cursor-new' },
        referredGarages: { hasMore: false, nextCursor: null },
      },
      garages: [{ id: 'garage-1' }, { id: 'garage-2' }],
    };
    serviceMocks.getDashboardData
      .mockResolvedValueOnce(firstResponse)
      .mockResolvedValueOnce(refreshedResponse);
    serviceMocks.getDashboardDataPage.mockResolvedValue({
      garages: [{ id: 'garage-3' }],
      hasMore: false,
      nextCursor: null,
    });

    const { result, unmount } = renderHook(() => useGarageSync({
      ...createBaseProps(),
      delegate: makeDelegate({ id: 'delegate-1', name: 'Delegate' }),
    }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.allGarages).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(result.current.allGarages).toHaveLength(2);

    await act(async () => {
      await result.current.loadMoreDelegateGarages();
    });
    expect(serviceMocks.getDashboardDataPage).toHaveBeenCalledWith(
      'delegate-1',
      'createdGarages',
      'created-cursor-new',
    );
    unmount();
  });

});
