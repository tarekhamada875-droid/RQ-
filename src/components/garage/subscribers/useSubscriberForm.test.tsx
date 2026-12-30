import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Garage, Subscriber } from '../../../types';
import { localSubscriberService } from '../../../offline/subscriberService';
import {
  SUBSCRIBER_DRAFT_NAME_STORAGE_KEY,
  SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY,
  SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY,
  SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY,
} from '../../../utils/storageKeys';
import { useSubscriberForm } from './useSubscriberForm';

const garage = { id: 'garage-1' } as Garage;
const subscriber = {
  id: 'subscriber-1',
  plateNumber: 'ABC 123',
  plateNumberRaw: 'ABC123',
  ownerName: 'Owner',
  phone: '01000000000',
  startDate: '2026-09-01',
  endDate: '2026-09-30',
  garageId: garage.id,
  createdAt: 1,
} as Subscriber;

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useSubscriberForm draft restoration', () => {
  it('reopens a saved add-form draft with its plate, name, and phone', () => {
    localStorage.setItem(SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY, 'ABC 123');
    localStorage.setItem(SUBSCRIBER_DRAFT_NAME_STORAGE_KEY, 'Owner');
    localStorage.setItem(SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY, '+201000000000');
    localStorage.setItem(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY, 'true');

    const hook = renderHook(() => useSubscriberForm(garage, vi.fn()));

    expect(hook.result.current.showAddModal).toBe(true);
    expect(hook.result.current.plateNumber).toBe('ABC 123');
    expect(hook.result.current.ownerName).toBe('Owner');
    expect(hook.result.current.phone).toBe('+201000000000');
    hook.unmount();
  });

  it('does not reopen an edit modal as an add-form draft', () => {
    const hook = renderHook(() => useSubscriberForm(garage, vi.fn()));

    act(() => hook.result.current.handleOpenEdit(subscriber));

    expect(hook.result.current.showAddModal).toBe(true);
    expect(localStorage.getItem(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY)).toBe('false');
    hook.unmount();

    const restored = renderHook(() => useSubscriberForm(garage, vi.fn()));
    expect(restored.result.current.showAddModal).toBe(false);
    restored.unmount();
  });

  it('persists a closed add form as closed', () => {
    const hook = renderHook(() => useSubscriberForm(garage, vi.fn()));

    act(() => hook.result.current.handleOpenAdd());
    expect(localStorage.getItem(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY)).toBe('true');

    act(() => hook.result.current.setShowAddModal(false));
    expect(localStorage.getItem(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY)).toBe('false');
    hook.unmount();
  });

  it('confirms renewal with the shared Cairo calendar calculation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-15T12:00:00Z'));
    const renew = vi.spyOn(localSubscriberService, 'renew').mockResolvedValue(undefined);
    const hook = renderHook(() => useSubscriberForm(garage, vi.fn()));

    act(() => hook.result.current.handleOpenRenew(subscriber));
    await act(async () => {
      await hook.result.current.handleConfirmRenew('month');
    });

    expect(renew).toHaveBeenCalledWith(garage.id, subscriber.id, {
      startDate: '2026-09-01',
      endDate: '2026-10-30',
    });
    hook.unmount();
  });
});
