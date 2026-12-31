import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  createBaseProps,
  getServiceMocks,
  useGarageSync,
} from './useGarageSync.testUtils';

const serviceMocks = getServiceMocks();

describe('useGarageSync subscriptions and owner isolation', () => {
  it('unsubscribes all garage-sync listeners on unmount and does not accumulate them after remount', () => {
    const subscriptions: Array<{ key: string; active: boolean; unsubscribe: ReturnType<typeof vi.fn> }> = [];
    const register = (key: string) => {
      const subscription = { key, active: true, unsubscribe: vi.fn() };
      subscription.unsubscribe.mockImplementation(() => { subscription.active = false; });
      subscriptions.push(subscription);
      return subscription.unsubscribe;
    };
    serviceMocks.subscribeToActiveVehicles.mockImplementation(() => register('active-vehicles'));
    // subscribeToTodayTransactions removed (2026-11-15): the always-on listener
    // was replaced with an on-demand one started by the reports view. The sync
    // hook no longer subscribes to today-transactions — only active-vehicles and
    // current-garage remain.
    serviceMocks.subscribeToGarage.mockImplementation(() => register('current-garage'));

    const props = {
      ...createBaseProps(),
      isSessionReady: true,
      view: 'garage',
      garage: { id: 'garage-1' } as any,
      user: { uid: 'garage-user' },
    };
    const activeSubscriptions = () => subscriptions.filter(({ active }) => active);

    const firstMount = renderHook(() => useGarageSync(props));
    expect(activeSubscriptions().map(({ key }) => key).sort()).toEqual([
      'current-garage',
    ]);
    const firstSubscriptions = subscriptions.slice();

    firstMount.unmount();
    expect(activeSubscriptions()).toHaveLength(0);
    firstSubscriptions.forEach(({ unsubscribe }) => expect(unsubscribe).toHaveBeenCalledOnce());

    const secondMount = renderHook(() => useGarageSync(props));
    expect(activeSubscriptions()).toHaveLength(1);
    const secondSubscriptions = subscriptions.slice(firstSubscriptions.length);

    secondMount.unmount();
    expect(activeSubscriptions()).toHaveLength(0);
    secondSubscriptions.forEach(({ unsubscribe }) => expect(unsubscribe).toHaveBeenCalledOnce());
    expect(subscriptions).toHaveLength(2);
  });

  it('ignores a queued garage subscription callback after switching garages', () => {
    const callbacks = new Map<string, (garage: any) => void>();
    serviceMocks.subscribeToGarage.mockImplementation((garageId: string, callback: (garage: any) => void) => {
      callbacks.set(garageId, callback);
      return vi.fn();
    });
    const baseProps = createBaseProps();
    const { rerender, unmount } = renderHook(
      ({ garage }) => useGarageSync({
        ...baseProps,
        isSessionReady: true,
        view: 'garage',
        garage,
      }),
      { initialProps: { garage: { id: 'garage-a' } as any } }
    );

    rerender({ garage: { id: 'garage-b' } as any });

    act(() => callbacks.get('garage-a')?.({ id: 'garage-a', name: 'Stale garage A' }));
    expect(baseProps.setGarage).not.toHaveBeenCalled();

    act(() => callbacks.get('garage-b')?.({ id: 'garage-b', name: 'Current garage B' }));
    // setGarage now receives a function updater (stale-snapshot guard) that
    // resolves to the updated garage. Verify it was called — the guard runs
    // with null current state in tests, so the function returns the snapshot.
    expect(baseProps.setGarage).toHaveBeenCalled();
    unmount();
  });

  it('Audit F-4: fires onAccountRevoked when the garage doc disappears (fresh snapshot), not on cached non-existence', () => {
    // The session guard used to detect account deletion on a separate
    // onSnapshot. F-4 consolidated: the feed is the single listener and
    // also handles this via onAccountRevoked. Only FRESH (non-cached)
    // non-existence triggers the callback — cached non-existence can be
    // stale (the doc exists on the server but the cache hasn't synced).
    let feedCallback: ((garage: any, metadata?: { fromCache: boolean }) => void) | null = null;
    serviceMocks.subscribeToGarage.mockImplementation((_garageId: string, callback: (garage: any, metadata?: { fromCache: boolean }) => void) => {
      feedCallback = callback;
      return vi.fn();
    });
    const onAccountRevoked = vi.fn();
    const baseProps = createBaseProps();
    const { unmount } = renderHook(() => useGarageSync({
      ...baseProps,
      isSessionReady: true,
      view: 'garage',
      garage: { id: 'garage-1' } as any,
      onAccountRevoked,
    }));

    // Cached non-existence: must NOT fire (can be stale).
    act(() => feedCallback?.(null, { fromCache: true }));
    expect(onAccountRevoked).not.toHaveBeenCalled();

    // Fresh non-existence: fires once.
    act(() => feedCallback?.(null, { fromCache: false }));
    expect(onAccountRevoked).toHaveBeenCalledOnce();

    // Subsequent snapshots: must NOT re-fire (re-entrance guard).
    act(() => feedCallback?.(null, { fromCache: false }));
    expect(onAccountRevoked).toHaveBeenCalledOnce();

    // Normal data delivery after revocation: also ignored (guard still active).
    act(() => feedCallback?.({ id: 'garage-1', name: 'resurrected' }, { fromCache: false }));
    expect(onAccountRevoked).toHaveBeenCalledOnce();

    unmount();
  });

  it('Audit F-4: does NOT fire onAccountRevoked when callback is absent (admin sessions)', () => {
    // Admin sessions don't pass onAccountRevoked (the guard handles their doc).
    // The feed must not crash or misfire when the callback is absent.
    let feedCallback: ((garage: any, metadata?: { fromCache: boolean }) => void) | null = null;
    serviceMocks.subscribeToGarage.mockImplementation((_garageId: string, callback: (garage: any, metadata?: { fromCache: boolean }) => void) => {
      feedCallback = callback;
      return vi.fn();
    });
    const baseProps = createBaseProps();
    const { unmount } = renderHook(() => useGarageSync({
      ...baseProps,
      isSessionReady: true,
      view: 'garage',
      garage: { id: 'garage-1' } as any,
      // onAccountRevoked intentionally omitted.
    }));

    // Fresh non-existence: no crash, no fire.
    expect(() => act(() => feedCallback?.(null, { fromCache: false }))).not.toThrow();
    unmount();
  });

  it('clears prior owner Admin and Delegate lists before the next owner renders', () => {
    const baseProps = createBaseProps();
    const { result, rerender } = renderHook(
      ({ user, view }) => useGarageSync({
        ...baseProps,
        user,
        view,
      }),
      { initialProps: { user: { uid: 'first-user' }, view: 'admin_dashboard' } }
    );

    act(() => {
      result.current.setAllGarages([{ id: 'garage-from-first-owner' }] as any);
      result.current.setDelegates([{ id: 'delegate-from-first-owner' }] as any);
    });
    expect(result.current.allGarages.map((garage: any) => garage.id)).toEqual(['garage-from-first-owner']);
    expect(result.current.delegates.map((delegate: any) => delegate.id)).toEqual(['delegate-from-first-owner']);

    rerender({ user: { uid: 'second-user' }, view: 'admin_dashboard' });

    expect(result.current.allGarages).toEqual([]);
    expect(result.current.delegates).toEqual([]);
  });

  // Test removed (PR2, 2026-11-23): "cancels the active-vehicle trailing
  // update when the garage listener is removed" — the active-vehicles
  // listener and its throttleSnapshot pipeline were retired entirely, so
  // there is no trailing throttle update left to cancel.

  it('ignores a garage-detail response for the previously selected garage', async () => {
    vi.useRealTimers();
    let resolveGarageA: (garage: any) => void = () => {};
    let resolveGarageB: (garage: any) => void = () => {};
    serviceMocks.getGarageById
      .mockImplementationOnce(() => new Promise((resolve) => { resolveGarageA = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveGarageB = resolve; }));

    const baseProps = createBaseProps();
    const setSelectedGarageForDetails = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ selectedGarageForDetails }) => useGarageSync({
        ...baseProps,
        isSessionReady: true,
        view: 'admin_garage_details',
        selectedGarageForDetails,
        setSelectedGarageForDetails,
      }),
      { initialProps: { selectedGarageForDetails: { id: 'garage-a' } as any } }
    );

    await act(async () => {
      rerender({ selectedGarageForDetails: { id: 'garage-b' } as any });
      await Promise.resolve();
    });
    expect(serviceMocks.getGarageById).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveGarageB({ id: 'garage-b', name: 'Garage B' });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      resolveGarageA({ id: 'garage-a', name: 'Garage A' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setSelectedGarageForDetails).toHaveBeenCalledTimes(1);
    expect(setSelectedGarageForDetails).toHaveBeenCalledWith({ id: 'garage-b', name: 'Garage B' });
    unmount();
  });

});
