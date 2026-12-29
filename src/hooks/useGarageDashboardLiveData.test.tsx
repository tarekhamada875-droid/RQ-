import { beforeEach, describe, expect, it } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { createMemoryNotebookStorage } from '../offline/memoryStorage';
import { setNotebookForTests } from '../offline/notebookInstance';
import type { NotebookStorage, NotebookSubscriber } from '../offline/types';
import { useGarageDashboardLiveData } from './useGarageDashboardLiveData';

function subscriber(id: string, garageId: string): NotebookSubscriber {
  return {
    id,
    garageId,
    plateNumber: `Plate ${id}`,
    plateNumberRaw: `Plate${id}`,
    ownerName: `Owner ${id}`,
    phone: '01000000000',
    startDate: '2026-10-01',
    endDate: '2026-10-18',
    createdAt: 1,
  };
}

describe('useGarageDashboardLiveData local subscribers', () => {
  let storage: NotebookStorage;

  beforeEach(async () => {
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
    await storage.replaceSubscribers([
      subscriber('garage-1-subscriber', 'garage-1'),
      subscriber('garage-2-subscriber', 'garage-2'),
    ]);
  });

  it('loads only the current garage local subscribers without server pagination', async () => {
    const { result } = renderHook(() => useGarageDashboardLiveData({
      garageId: 'garage-1',
      isAuthenticated: true,
      shouldSubscribeToSubscribers: true,
    }));

    await waitFor(() => expect(result.current.subscriberPage.hasSnapshot).toBe(true));
    expect(result.current.subscriberPage.subscribers.map((entry) => entry.id)).toEqual(['garage-1-subscriber']);
    expect(result.current.subscriberPage.lastDoc).toBeNull();
    expect(result.current.subscriberPage.hasMore).toBe(false);
  });

  it('does not load subscribers while the subscriber view is disabled', () => {
    const { result } = renderHook(() => useGarageDashboardLiveData({
      garageId: 'garage-1',
      isAuthenticated: true,
      shouldSubscribeToSubscribers: false,
    }));

    expect(result.current.subscriberPage.hasSnapshot).toBe(false);
    expect(result.current.subscriberPage.subscribers).toEqual([]);
  });

  it('switches the visible list when the garage changes', async () => {
    const { result, rerender } = renderHook(
      ({ garageId }) => useGarageDashboardLiveData({
        garageId,
        isAuthenticated: true,
        shouldSubscribeToSubscribers: true,
      }),
      { initialProps: { garageId: 'garage-1' } },
    );

    await waitFor(() => expect(result.current.subscriberPage.subscribers[0]?.id).toBe('garage-1-subscriber'));
    rerender({ garageId: 'garage-2' });
    await waitFor(() => expect(result.current.subscriberPage.subscribers[0]?.id).toBe('garage-2-subscriber'));
    expect(result.current.subscriberPage.garageId).toBe('garage-2');
  });
});
