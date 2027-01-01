import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
}));

vi.mock('../api/apiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/apiClient')>();
  return { ...actual, apiFetch: apiMocks.apiFetch };
});

import { garageService } from './garageService';

describe('garageService package sales pagination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.apiFetch.mockResolvedValue({ success: true, sales: [], hasMore: false, nextCursor: null });
  });

  it('omits the cursor on the first page', async () => {
    await garageService.getMyPackageSales();

    expect(apiMocks.apiFetch).toHaveBeenCalledWith('/api/garages/package-sales?limit=50');
  });

  it('round-trips the opaque cursor in the before query parameter', async () => {
    const cursor = '2000.sale/1+';
    const query = new URLSearchParams({ limit: '50', before: cursor }).toString();

    await garageService.getMyPackageSales(cursor);

    expect(apiMocks.apiFetch).toHaveBeenCalledWith(`/api/garages/package-sales?${query}`);
  });
});
