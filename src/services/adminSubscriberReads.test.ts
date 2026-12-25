import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiCall: vi.fn(),
  apiFetch: vi.fn(),
}));

vi.mock('../api/apiCall', () => ({ apiCall: mocks.apiCall }));
vi.mock('../api/apiClient', () => ({
  apiFetch: mocks.apiFetch,
  ApiError: class ApiError extends Error {},
}));

import { adminSubscriberService, getSubscribersDelta } from './adminSubscriberService';

const subscriber = {
  id: 'subscriber-1',
  plateNumber: 'ABC 123',
  plateNumberRaw: 'ABC123',
  ownerName: 'Owner',
  phone: '0100000000',
  startDate: '2026-01-01',
  endDate: '2026-02-01',
  garageId: 'garage-1',
  createdAt: 1,
};
const pageData = { subscribers: [subscriber], nextCursor: 'next-cursor', hasMore: true };
const deltaData = {
  changed: [subscriber],
  deletedIds: [],
  deletionsTruncated: false,
  activeCount: 1,
  serverTime: 2000,
  syncCursor: 9,
  fullSyncRequired: false,
  nextCursor: null,
  hasMore: false,
};

describe('subscriber read envelope handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.apiFetch.mockImplementation((url: string) => {
      if (url.includes('/by-plate')) return Promise.resolve({ success: true, data: { subscriber } });
      if (url.includes('/delta')) return Promise.resolve({ success: true, data: deltaData });
      return Promise.resolve({ success: true, data: pageData });
    });
  });

  it('uses apiCall for subscriber pages', async () => {
    mocks.apiCall.mockResolvedValue(pageData);
    const page = await adminSubscriberService.getMoreSubscribers('garage-1', 'cursor-1');
    expect(mocks.apiCall).toHaveBeenCalledWith('/api/garages/garage-1/subscribers?cursor=cursor-1');
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(page).toEqual({ subscribers: [subscriber], lastDoc: 'next-cursor', hasMore: true });
  });

  it('uses apiCall for plate lookups', async () => {
    mocks.apiCall.mockResolvedValue({ subscriber });
    const result = await adminSubscriberService.getSubscriberByPlateOnce('garage-1', 'ABC 123');
    expect(mocks.apiCall).toHaveBeenCalledOnce();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(result).toEqual(subscriber);
  });

  it('uses apiCall for delta reads', async () => {
    mocks.apiCall.mockResolvedValue(deltaData);
    const page = await getSubscribersDelta('garage-1', 1000, null, 7);
    expect(mocks.apiCall).toHaveBeenCalledWith('/api/garages/garage-1/subscribers/delta?since=1000&syncCursor=7');
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(page).toEqual({
      changed: [subscriber],
      deletedIds: [],
      deletionsTruncated: false,
      activeCount: 1,
      serverTime: 2000,
      syncCursor: 9,
      fullSyncRequired: false,
      nextCursor: null,
      hasMore: false,
    });
  });
});
