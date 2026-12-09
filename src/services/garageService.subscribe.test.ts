import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
}));

// Keep the real ApiError so instanceof/status checks in the service behave
// exactly as in production.
vi.mock('../api/apiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/apiClient')>();
  return { ...actual, apiFetch: apiMocks.apiFetch };
});

vi.mock('../utils/serviceErrors', () => ({
  handleFirestoreError: vi.fn((error) => { throw error; }),
  OperationType: { GET: 'get', LIST: 'list' },
}));

vi.mock('../utils/listenerTracker', () => ({
  listenerTracker: { register: vi.fn(() => vi.fn()) },
}));

import { garageService } from './garageService';
import { ApiError } from '../api/apiClient';

const notFoundError = () => new ApiError('GARAGE_NOT_FOUND', {
  code: 'GARAGE_NOT_FOUND',
  status: 404,
  envelope: { success: false, error: 'GARAGE_NOT_FOUND' },
});

const GARAGE_URL = '/api/garages/garage-1';
const garagePayload = (overrides: Record<string, unknown> = {}) => ({
  success: true,
  garage: { id: 'garage-1', name: 'جراج', carsInside: 3, ...overrides },
});

describe('garageService.subscribeToGarage — Worker-polled refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers the garage doc immediately with fresh metadata', async () => {
    apiMocks.apiFetch.mockResolvedValueOnce(garagePayload());

    const callback = vi.fn();
    const unsubscribe = garageService.subscribeToGarage('garage-1', callback);

    await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
    expect(apiMocks.apiFetch).toHaveBeenCalledWith(GARAGE_URL);
    const [garage, metadata] = callback.mock.calls[0];
    expect(garage).toMatchObject({ id: 'garage-1', name: 'جراج' });
    expect(metadata).toEqual({ fromCache: false, hasPendingWrites: false });

    unsubscribe();
  });

  it('delivers null when the Worker answers 404 (account-revocation path)', async () => {
    apiMocks.apiFetch.mockRejectedValueOnce(notFoundError());

    const callback = vi.fn();
    const unsubscribe = garageService.subscribeToGarage('garage-1', callback);

    await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
    const [garage, metadata] = callback.mock.calls[0];
    expect(garage).toBeNull();
    expect(metadata).toEqual({ fromCache: false, hasPendingWrites: false });

    unsubscribe();
  });

  it('keeps polling on the 5-minute truth-anchor cadence and never overlaps a slow request', async () => {
    apiMocks.apiFetch.mockResolvedValue(garagePayload({ carsInside: 1 }));

    const callback = vi.fn();
    const unsubscribe = garageService.subscribeToGarage('garage-1', callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());

    await vi.advanceTimersByTimeAsync(300_000);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);

    // Slow request in flight: the next tick must be skipped, not queued.
    let releaseSecond: (value: unknown) => void = () => {};
    apiMocks.apiFetch.mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(3); // still in flight → skipped
    releaseSecond(garagePayload());
    await Promise.resolve();
    await Promise.resolve();

    unsubscribe();
  });

  it('does not poll while the tab is hidden', async () => {
    apiMocks.apiFetch.mockResolvedValue(garagePayload());

    const callback = vi.fn();
    const unsubscribe = garageService.subscribeToGarage('garage-1', callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(2);

    unsubscribe();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('stops fetching after unsubscribe', async () => {
    apiMocks.apiFetch.mockResolvedValue(garagePayload());

    const unsubscribe = garageService.subscribeToGarage('garage-1', vi.fn());
    await vi.waitFor(() => expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1));

    unsubscribe();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(1);
  });

  it('survives transient failures and retries on the next tick', async () => {
    apiMocks.apiFetch
      .mockResolvedValueOnce(garagePayload())
      .mockRejectedValueOnce(new Error('NETWORK_ERROR'))
      .mockResolvedValueOnce(garagePayload({ carsInside: 9 }));

    const callback = vi.fn();
    const unsubscribe = garageService.subscribeToGarage('garage-1', callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));

    await vi.advanceTimersByTimeAsync(300_000);
    expect(callback).toHaveBeenCalledTimes(1); // failed poll delivers nothing

    await vi.advanceTimersByTimeAsync(300_000);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(callback.mock.calls[1][0]).toMatchObject({ carsInside: 9 });

    unsubscribe();
  });
});

describe('garageService.getGarageById — Worker detail route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the garage on success and null on 404', async () => {
    apiMocks.apiFetch.mockResolvedValueOnce(garagePayload({ name: 'تفاصيل' }));
    expect(await garageService.getGarageById('garage-1')).toMatchObject({ name: 'تفاصيل' });

    apiMocks.apiFetch.mockRejectedValueOnce(notFoundError());
    expect(await garageService.getGarageById('garage-1')).toBeNull();
  });
});
