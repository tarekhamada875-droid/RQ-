import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
}));

vi.mock('../api/apiClient', () => ({
  apiFetch: apiMocks.apiFetch,
}));

vi.mock('../utils/serviceErrors', () => ({
  handleServiceError: vi.fn((error) => { throw error; }),
  OperationType: { LIST: 'list' }
}));

import { adminService } from './adminService';
import { getSubscribersDelta } from './adminSubscriberService';

const makeSubscriber = (index: number) => ({
  id: `subscriber-${index}`,
  plateNumber: `plate-${index}`,
  plateNumberRaw: `plate-${index}`,
  ownerName: `Subscriber ${index}`,
  phone: `0100000${index}`,
  startDate: '2026-10-01',
  endDate: '2026-11-01',
  garageId: 'garage-pagination-test'
});

describe('subscriber list cursor pagination via the Worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the first page without a cursor and reports hasMore with the next cursor', async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) => makeSubscriber(index));
    apiMocks.apiFetch.mockResolvedValueOnce({
      success: true,
      data: { garageId: 'garage-pagination-test', subscribers: firstPage, nextCursor: 'cursor-token-1', hasMore: true }
    });

    const onFirstPage = vi.fn();
    const unsubscribe = adminService.subscribeToSubscribers('garage-pagination-test', onFirstPage);

    await vi.waitFor(() => expect(onFirstPage).toHaveBeenCalledOnce());
    const [firstPageSubs, firstPageInfo] = onFirstPage.mock.calls[0];
    expect(firstPageSubs).toHaveLength(50);
    expect(firstPageSubs[0].id).toBe('subscriber-0');
    expect(firstPageInfo).toEqual({ lastDoc: 'cursor-token-1', hasMore: true });

    expect(apiMocks.apiFetch).toHaveBeenCalledOnce();
    const requestedUrl = apiMocks.apiFetch.mock.calls[0][0] as string;
    expect(requestedUrl).toBe('/api/garages/garage-pagination-test/subscribers?');
    expect(requestedUrl).not.toContain('cursor=');

    unsubscribe();
  });

  it('loads subsequent records by passing the cursor token to the Worker', async () => {
    apiMocks.apiFetch.mockResolvedValueOnce({
      success: true,
      data: { garageId: 'garage-pagination-test', subscribers: [makeSubscriber(50), makeSubscriber(51)], nextCursor: null, hasMore: false }
    });

    const nextPage = await adminService.getMoreSubscribers('garage-pagination-test', 'cursor-token-1');

    expect(apiMocks.apiFetch).toHaveBeenCalledOnce();
    const requestedUrl = apiMocks.apiFetch.mock.calls[0][0] as string;
    expect(requestedUrl).toBe('/api/garages/garage-pagination-test/subscribers?cursor=cursor-token-1');

    expect(nextPage.subscribers.map(({ id }) => id)).toEqual(['subscriber-50', 'subscriber-51']);
    expect(nextPage.hasMore).toBe(false);
    expect(nextPage.lastDoc).toBeNull();
  });

  it('passes the event cursor and maps the full-resync metadata', async () => {
    apiMocks.apiFetch.mockResolvedValueOnce({
      success: true,
      data: {
        changed: [], deletedIds: [], deletionsTruncated: false, activeCount: 0,
        serverTime: 2_000, syncCursor: 9, fullSyncRequired: false, nextCursor: null, hasMore: false
      }
    });

    const page = await getSubscribersDelta('garage-pagination-test', 1_000, null, 7);

    const requestedUrl = apiMocks.apiFetch.mock.calls[0][0] as string;
    expect(requestedUrl).toBe('/api/garages/garage-pagination-test/subscribers/delta?since=1000&syncCursor=7');
    expect(page.syncCursor).toBe(9);
    expect(page.fullSyncRequired).toBe(false);
  });
});
